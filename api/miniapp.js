import {claimStoryLease,releaseStoryLease} from '../lib/vetogram-story-lease.js';
import {privateRequestUser} from '../lib/vetogram-private-auth.js';
import {businessConnectionReadiness} from '../lib/vetogram-business-readiness.js';
import crypto from 'node:crypto';
import { publishPhotoStory, publishPhotoStoryUserSession, deleteStoryUserSession, friendlyPublishError, preflightUserStory, storyFailureCode, publishWithBusinessFallback, assertBusinessStoryAudience, businessStoryAudienceAllowed, ownerPublicStoryMode, applyOwnerPublicStoryMode, STORY_PERIOD_SECONDS } from '../lib/story-app-publisher.js';
import {beginStoryVideoUpload,storeStoryVideoChunk,cancelStoryVideoUpload,readStoryVideoUpload} from '../lib/story-video-upload.js';
import {validateStoryPortalLink} from '../lib/story-portal-media-area.js';
import {
  getBusinessConnectionState,
  getViewerSession,
  listActivityEvents,
  listStoryArchive,
  markStoryDeleted,
  trackPublishedStory,
  upsertBusinessConnectionState,
} from '../lib/viewer-sync-store.js';
import { openJson } from '../lib/viewer-sync-crypto.js';
import {telegramOwnerError} from '../lib/telegram-owner-runtime.js';

const MAX_SAVED_USERS = 100;
const MAX_HISTORY = 12;
const PICK_SELECTED = 10101;
const PICK_EXCLUDED = 10102;

function telegramUrl(token, method) {
  return `https://api.telegram.org/bot${token}/${method}`;
}

async function tg(token, method, body = {}) {
  const response = await fetch(telegramUrl(token, method), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal:AbortSignal.timeout(15000),
  });
  let data;
  try { data = await response.json(); } catch { data = null; }
  if (!response.ok || !data?.ok) {
    const error = new Error(`${method}: ${data?.description || response.statusText || response.status}`);
    error.telegram = data;
    throw error;
  }
  return data.result;
}

function productionBaseUrl(req) {
  const configured = String(process.env.STORY_PILOT_BASE_URL || '').trim();
  if (configured) return configured.replace(/\/$/, '');

  const productionHost = String(process.env.VERCEL_PROJECT_PRODUCTION_URL || '').trim();
  if (productionHost) {
    return `https://${productionHost.replace(/^https?:\/\//, '').replace(/\/$/, '')}`;
  }

  const forwardedHost = req.headers['x-forwarded-host'];
  const host = Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost || req.headers.host;
  return `https://${host}`;
}

function normalizeUsername(value) {
  return String(value || '').trim().replace(/^@/, '').replace(/[^a-zA-Z0-9_]/g, '');
}

function parseUsernames(value) {
  const source = Array.isArray(value) ? value : String(value || '').split(/[\s,;]+/);
  return [...new Set(source.map(normalizeUsername).filter(Boolean))].slice(0, MAX_SAVED_USERS);
}

const AUDIENCE_CODE = {
  standard: 's',
  all: 'a',
  contacts: 'c',
  close: 'f',
  selected: 'u',
};

const CODE_AUDIENCE = Object.fromEntries(Object.entries(AUDIENCE_CODE).map(([key, value]) => [value, key]));

function encodeHistory(history = []) {
  return history.slice(0, MAX_HISTORY).map(item => [
    String(item.id || ''),
    Math.max(0, Number(item.ts || 0)).toString(36),
    AUDIENCE_CODE[item.audience] || 's',
    Math.max(0, Number(item.excluded || 0)),
    Math.max(0, Number(item.selected || 0)),
    item.protect ? 1 : 0,
    item.deleted ? 1 : 0,
  ].join('.')).join('~');
}

function decodeHistory(value) {
  return String(value || '').split('~').filter(Boolean).slice(0, MAX_HISTORY).map(chunk => {
    const [id, ts36, audienceCode, excluded, selected, protect, deleted] = chunk.split('.');
    return {
      id: String(id || ''),
      ts: parseInt(ts36 || '0', 36) || 0,
      audience: CODE_AUDIENCE[audienceCode] || 'standard',
      excluded: Number(excluded || 0) || 0,
      selected: Number(selected || 0) || 0,
      protect: protect === '1',
      deleted: deleted === '1',
    };
  }).filter(item => item.id);
}

function markHistoryDeleted(history, storyId) {
  return (history || []).map(item => String(item.id) === String(storyId) ? { ...item, deleted: true } : item);
}

function appendHistory(settings, story) {
  const record = {
    id: String(story.id),
    ts: Math.floor(Date.now() / 1000),
    audience: story.verifiedAudience || settings.audience || 'standard',
    excluded: settings.excluded?.length || 0,
    selected: settings.selected?.length || 0,
    protect: Boolean(settings.protect),
    deleted: false,
  };
  return [
    record,
    ...(settings.history || []).filter(item => String(item.id) !== record.id),
  ].slice(0, MAX_HISTORY);
}

function mergeDurableHistory(rows = [], localHistory = []) {
  const local = new Map((localHistory || []).map(item => [String(item.id), item]));
  const durable = (Array.isArray(rows) ? rows : []).map(row => {
    const fallback = local.get(String(row.story_id)) || {};
    const postedMs = row.posted_at ? new Date(row.posted_at).getTime() : NaN;
    return {
      id: String(row.story_id),
      ts: Number.isFinite(postedMs) ? Math.floor(postedMs / 1000) : Number(fallback.ts || 0),
      audience: row.audience || fallback.audience || 'standard',
      excluded: fallback.id ? Number(fallback.excluded || 0) : null,
      selected: fallback.id ? Number(fallback.selected || 0) : null,
      countsKnown: Boolean(fallback.id),
      protect: Boolean(row.protected),
      deleted: Boolean(row.deleted_at || row.active === false),
      views: Number(row.last_views_count || 0),
      identified: Number(row.last_identified_count || 0),
      reactions: Number(row.last_reactions_count || 0),
      forwards: Number(row.last_forwards_count || 0),
      lastSyncAt: row.last_sync_at || null,
      lastError: row.last_error || null,
    };
  });

  const seen = new Set(durable.map(item => String(item.id)));
  for (const item of localHistory || []) {
    if (!seen.has(String(item.id))) durable.push(item);
  }

  return durable
    .sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0))
    .slice(0, 100);
}

function analyticsFromHistory(history = []) {
  const active = history.filter(item => !item.deleted);
  const audienceCounts = active.reduce((acc, item) => {
    const key = item.audience || 'standard';
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {});

  return {
    storiesTracked: history.length,
    activeTracked: active.length,
    protectedStories: active.filter(item => item.protect).length,
    totalExcluded: active.reduce((sum, item) => sum + (Number(item.excluded) || 0), 0),
    audienceCounts,
    lastPublishedAt: active[0]?.ts || history[0]?.ts || null,
  };
}

function userPicker(kind) {
  const isExclude = kind === 'exclude';
  return {
    keyboard: [[{
      text: isExclude ? '🚫 Добавить людей (до 10)' : '🎯 Добавить людей (до 10)',
      request_users: {
        request_id: isExclude ? PICK_EXCLUDED : PICK_SELECTED,
        user_is_bot: false,
        max_quantity: 10,
        request_name: true,
        request_username: true,
        request_photo: true,
      },
    }], [{ text: '✖️ Отмена' }]],
    resize_keyboard: true,
    one_time_keyboard: true,
    input_field_placeholder: 'Нажми кнопку — откроется список людей',
  };
}

async function clearReplyKeyboard(token, chatId) {
  try {
    const message = await tg(token, 'sendMessage', {
      chat_id: chatId,
      text: '·',
      disable_notification: true,
      reply_markup: { remove_keyboard: true },
    });
    if (message?.message_id) {
      await tg(token, 'deleteMessage', { chat_id: chatId, message_id: message.message_id }).catch(() => {});
    }
  } catch {}
}

async function beginNativePicker(token, chatId, baseUrl, settings, kind) {
  if (kind === 'exclude' && !['all', 'contacts'].includes(settings.audience)) {
    throw new Error('Исключения работают для режимов «Все» и «Контакты»');
  }

  await clearReplyKeyboard(token, chatId);
  const prompt = await tg(token, 'sendMessage', {
    chat_id: chatId,
    text: kind === 'exclude'
      ? `🚫 Добавь людей, которым Story показывать НЕ надо.\n\nСейчас исключено: ${settings.excluded?.length || 0}. Telegram позволяет выбрать до 10 за один раз — потом можно добавить следующую группу.`
      : `🎯 Добавь людей, которым нужно показать Story.\n\nСейчас выбрано: ${settings.selected?.length || 0}. Telegram позволяет выбрать до 10 за один раз — потом можно добавить следующую группу.`,
    disable_notification: true,
    reply_markup: userPicker(kind),
  });

  const next = { ...settings, picking: kind, pickerMessage: prompt.message_id };
  await saveSettings(token, chatId, baseUrl, next);
  return next;
}

function defaultSettings() {
  return {
    bc: null,
    canStories: false,
    canReadMessages: false,
    audience: 'standard',
    selected: [],
    excluded: [],
    picking: '',
    panel: null,
    pickerMessage: null,
    lastMessage: null,
    lastStory: null,
    lastPublishNonce: null,
    history: [],
    processing: false,
    protect: false,
  };
}

function parseStoredSettings(menu) {
  if (menu?.type !== 'web_app' || !menu?.web_app?.url) return defaultSettings();
  try {
    const url = new URL(menu.web_app.url);
    const bc = url.searchParams.get('bc') || null;
    const canStoriesParam = url.searchParams.get('cs');
    const canReadMessagesParam = url.searchParams.get('cr');
    return {
      bc,
      canStories: canStoriesParam === null ? Boolean(bc) : canStoriesParam === '1',
      canReadMessages: canReadMessagesParam === '1',
      audience: url.searchParams.get('aud') || 'standard',
      selected: (url.searchParams.get('sel') || '').split(',').map(normalizeUsername).filter(Boolean).slice(0, MAX_SAVED_USERS),
      excluded: (url.searchParams.get('exc') || '').split(',').map(normalizeUsername).filter(Boolean).slice(0, MAX_SAVED_USERS),
      picking: url.searchParams.get('pick') || '',
      panel: Number(url.searchParams.get('panel') || 0) || null,
      pickerMessage: Number(url.searchParams.get('pm') || 0) || null,
      lastMessage: Number(url.searchParams.get('lm') || 0) || null,
      lastStory: url.searchParams.get('ls') || null,
      lastPublishNonce: url.searchParams.get('pn') || null,
      history: decodeHistory(url.searchParams.get('hist')),
      processing: url.searchParams.get('pr') === '1',
      processingAt:Number(url.searchParams.get('prt')||0),
      processingNonce:url.searchParams.get('prn')||null,
      lastFailureNonce:url.searchParams.get('pfn')||null,lastFailureCode:url.searchParams.get('pf')||null,
      protect: url.searchParams.get('prot') === '1',
    };
  } catch {
    return defaultSettings();
  }
}

async function getStoredSettings(token, chatId) {
  let menuSettings = defaultSettings();
  try {
    const menu = await tg(token, 'getChatMenuButton', { chat_id: chatId });
    menuSettings = parseStoredSettings(menu);
  } catch {}

  try {
    const durable = await getBusinessConnectionState(chatId);
    if (durable) {
      return applyOwnerPublicStoryMode({
        ...menuSettings,
        bc: durable.isEnabled ? durable.businessConnectionId : null,
        canStories: durable.isEnabled && durable.canManageStories,
        canReadMessages: durable.isEnabled && durable.canReadMessages,
      },chatId);
    }
  } catch (error) {
    console.warn('Durable Business connection read skipped', error?.message || String(error));
  }

  return applyOwnerPublicStoryMode(menuSettings,chatId);
}

async function saveSettings(token, chatId, baseUrl, settings) {
  settings=applyOwnerPublicStoryMode(settings,chatId);
  const url = new URL('/studio.html', baseUrl);
  if (settings.bc) {
    url.searchParams.set('bc', settings.bc);
    url.searchParams.set('cs', settings.canStories ? '1' : '0');
    url.searchParams.set('cr', settings.canReadMessages ? '1' : '0');
  }
  url.searchParams.set('aud', settings.audience || 'standard');
  if (settings.selected?.length) url.searchParams.set('sel', settings.selected.slice(0, MAX_SAVED_USERS).join(','));
  if (settings.excluded?.length) url.searchParams.set('exc', settings.excluded.slice(0, MAX_SAVED_USERS).join(','));
  if (settings.picking) url.searchParams.set('pick', settings.picking);
  if (settings.panel) url.searchParams.set('panel', String(settings.panel));
  if (settings.pickerMessage) url.searchParams.set('pm', String(settings.pickerMessage));
  if (settings.lastMessage) url.searchParams.set('lm', String(settings.lastMessage));
  if (settings.lastStory) url.searchParams.set('ls', String(settings.lastStory));
  if (settings.lastPublishNonce) url.searchParams.set('pn', String(settings.lastPublishNonce).slice(0, 120));
  if(settings.lastFailureNonce&&settings.lastFailureCode){url.searchParams.set('pfn',settings.lastFailureNonce);url.searchParams.set('pf',settings.lastFailureCode);}
  if (settings.history?.length) url.searchParams.set('hist', encodeHistory(settings.history));
  if (settings.processing) {url.searchParams.set('pr', '1');if(settings.processingAt)url.searchParams.set('prt',String(settings.processingAt));if(settings.processingNonce)url.searchParams.set('prn',settings.processingNonce);}
  if (settings.protect) url.searchParams.set('prot', '1');

  await tg(token, 'setChatMenuButton', {
    chat_id: chatId,
    menu_button: {
      type: 'web_app',
      text: 'VETOGRAM',
      web_app: { url: url.toString() },
    },
  });
}

function validateInitData(initData, token) {
  if (!initData || !token) return null;

  const params = new URLSearchParams(initData);
  const hash = String(params.get('hash') || '');
  if (!/^[a-f0-9]{64}$/i.test(hash)) return null;

  params.delete('hash');
  const checkString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');

  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  const expected = crypto.createHmac('sha256', secret).update(checkString).digest('hex');

  const actualBuffer = Buffer.from(hash, 'hex');
  const expectedBuffer = Buffer.from(expected, 'hex');
  if (actualBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(actualBuffer, expectedBuffer)) {
    return null;
  }

  const authDate = Number(params.get('auth_date') || 0);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(authDate) || authDate <= 0 || Math.abs(now - authDate) > 86400) {
    return null;
  }

  try {
    const user = JSON.parse(params.get('user') || '{}');
    if (!user?.id) return null;
    return user;
  } catch {
    return null;
  }
}

function publicState(settings, extra = {}) {
  const personalConnected = Boolean(settings.userSessionConnected);
  const businessConnected = Boolean(settings.bc);
  const businessStoriesReady = Boolean(settings.bc && settings.canStories);
  const connection = personalConnected || businessStoriesReady
    ? 'ready'
    : businessConnected
      ? 'needs_permission'
      : 'unknown';

  const history = settings.history?.length
    ? settings.history
    : settings.lastStory
      ? [{
          id: String(settings.lastStory),
          ts: 0,
          audience: settings.audience || 'standard',
          excluded: settings.excluded?.length || 0,
          selected: settings.selected?.length || 0,
          protect: Boolean(settings.protect),
          deleted: false,
        }]
      : [];

  return {
    connection,
    ready: connection === 'ready',
    connectionMode: personalConnected ? 'user-session' : businessConnected ? 'business' : 'none',
    accountConnection: {
      connected: personalConnected,
      account: settings.userSessionAccount || null,
    },
    ownerPublicStoryMode: settings.ownerPublicStoryMode===true,
    audience: settings.audience || 'standard',
    selected: settings.selected || [],
    excluded: settings.excluded || [],
    protect: Boolean(settings.protect),
    lastStory: settings.lastStory || null,
    history,
    analytics: analyticsFromHistory(history),
    processing: Boolean(settings.processing&&settings.processingAt&&Date.now()-settings.processingAt<340000),
    readPermission: Boolean(settings.canReadMessages),
    businessPermissions: {
      connected: businessConnected,
      stories: Boolean(settings.canStories),
      messages: Boolean(settings.canReadMessages),
    },
    storyPermission: businessStoriesReady || personalConnected,
    advancedPrivacy: Boolean(process.env.TELEGRAM_API_ID && process.env.TELEGRAM_API_HASH),
    viewerSync: {
      available: false,
      requiresUserSession: true,
      reason: 'user_mtproto_session_required',
    },
    ...extra,
  };
}

async function refreshConnection(token, chatId, baseUrl, settings) {
  if (!settings.bc) {
    const next = { ...settings, canStories: false, canReadMessages: false };
    return { settings: next, live: false, rights: false, readRights: false };
  }

  try {
    const connection = await tg(token, 'getBusinessConnection', {
      business_connection_id: settings.bc,
    });
    // A Bot API result for a different Telegram account/connection must
    // never authorize a Story or overwrite this owner's durable connection.
    const verified=businessConnectionReadiness(chatId,settings.bc,connection);
    if (verified.botApi==='not-verified') {
      return {settings,live:false,rights:false,readRights:false,
        degraded:true,ownerUnverified:true};
    }
    const live=verified.botApi==='verified';
    const rights=live && verified.storiesPermission==='granted';
    const readRights=live && connection.rights?.can_read_messages===true;

    if (!live) {
      const next = { ...settings, bc: null, canStories: false, canReadMessages: false };
      await saveSettings(token, chatId, baseUrl, next);
      return { settings: next, live: false, rights: false, readRights: false };
    }

    const next = {
      ...settings,
      canStories: rights,
      canReadMessages: readRights,
    };
    if (
      next.canStories !== settings.canStories
      || next.canReadMessages !== settings.canReadMessages
    ) {
      await saveSettings(token, chatId, baseUrl, next);
    }
    await upsertBusinessConnectionState({
      telegramUserId: chatId,
      businessConnectionId: connection.id,
      isEnabled: true,
      canManageStories: rights,
      canReadMessages: readRights,
      source: 'miniapp_verify',
      lastVerifiedAt: new Date().toISOString(),
    }).catch(() => {});
    return { settings: next, live: true, rights, readRights };
  } catch (error) {
    // Keep the stored connection for future retries, but never report
    // *verified* live rights from cached data while Telegram is unreachable.
    // A stale cached right must not authorize a Story publish request.
    console.warn('Business connection verification deferred', error?.message || String(error));
    return {
      settings,
      live: false,
      rights: false,
      readRights: false,
      degraded: true,
    };
  }
}

function setNoStore(res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
}

export default async function handler(req, res) {
  setNoStore(res);

  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    res.status(500).json({ ok: false, error: 'Vetogram is not configured' });
    return;
  }

  const initData = String(req.headers['x-telegram-init-data'] || '');
  const user = privateRequestUser(req, token, validateInitData);
  if (!user) {
    res.status(401).json({ ok: false, error: 'Open Vetogram inside Telegram' });
    return;
  }

  const chatId = user.id;
  const baseUrl = productionBaseUrl(req);

  let storyLease=null;
  try {
    const body=req.method==='POST'?(typeof req.body==='string'?JSON.parse(req.body||'{}'):req.body||{}):{};
    const action=String(body.action||'');
    // Signed upload tickets bind every chunk to the authenticated owner. No Telegram/menu round trip for chunks.
    if(req.method==='POST'&&action==='story_video_chunk'){await storeStoryVideoChunk(chatId,token,body);return res.status(200).json({ok:true});}
    if(req.method==='POST'&&action==='cancel_story_video'){await cancelStoryVideoUpload(chatId,token,body.uploadTicket);return res.status(200).json({ok:true});}
    if(req.method==='POST'&&action==='publish_status'){
      const previous=parseStoredSettings(await tg(token,'getChatMenuButton',{chat_id:chatId}));
      const published=Boolean(body.nonce&&previous.lastPublishNonce===body.nonce&&previous.lastStory);
      const failure=body.nonce&&previous.lastFailureNonce===body.nonce?previous.lastFailureCode:null;
      return res.status(200).json({ok:true,published,failure,reason:failure?friendlyPublishError(failure):null,storyId:published?String(previous.lastStory):null,processing:!published&&previous.processing&&previous.processingNonce===body.nonce&&Date.now()-previous.processingAt<340000,state:publicState(previous)});
    }
    let [settings,userSessionRow] = await Promise.all([getStoredSettings(token,chatId),getViewerSession(String(chatId)).catch(error => {
      console.warn('Telegram user session lookup skipped', error?.message || String(error));
      return null;
    })]);
    settings = {
      ...settings,
      userSessionConnected: userSessionRow?.status === 'active' &&
        String(userSessionRow.telegram_account_user_id || '') === String(chatId),
      userSessionAccount: userSessionRow?.status === 'active' ? {
        id: userSessionRow.telegram_account_user_id || null,
        username: userSessionRow.telegram_account_username || '',
        firstName: userSessionRow.telegram_account_first_name || '',
      } : null,
    };

    settings=applyOwnerPublicStoryMode(settings,chatId);
    if (req.method === 'GET') {
      const archivePromise = listStoryArchive(chatId, 100).catch(error => {
        console.warn('Mini App durable archive fallback', error?.message || error);
        return null;
      });
      const activityPromise = listActivityEvents(chatId, 20).catch(error => {
        console.warn('Mini App activity fallback', error?.message || error);
        return [];
      });
      const [refreshed, archiveRows, activity] = await Promise.all([
        refreshConnection(token, chatId, baseUrl, settings),
        archivePromise,
        activityPromise,
      ]);
      settings = refreshed.settings;

      const durableHistory = Array.isArray(archiveRows)
        ? mergeDurableHistory(archiveRows, settings.history || [])
        : (settings.history || []);

      res.status(200).json({
        ok: true,
        user: {
          id: user.id,
          firstName: user.first_name || '',
          username: user.username || '',
          photoUrl: user.photo_url || '',
        },
        state: publicState(settings, {
          live: refreshed.live,
          storyPermission: Boolean(refreshed.rights || refreshed.settings.userSessionConnected),
          readPermission: refreshed.readRights,
          lastStory: durableHistory.find(item => !item.deleted)?.id || settings.lastStory || null,
          history: durableHistory,
          analytics: analyticsFromHistory(durableHistory),
        }),
        activity,
      });
      return;
    }

    if (req.method !== 'POST') {
      res.status(405).json({ ok: false, error: 'Method not allowed' });
      return;
    }

    if(ownerPublicStoryMode(chatId)&&['audience','set_selected','set_excluded','clear_selected','clear_excluded','picker_selected','picker_exclude'].includes(action)){
      await saveSettings(token,chatId,baseUrl,settings);
      return res.status(200).json({ok:true,state:publicState(settings)});
    }
    if(action==='story_options'||action==='story_preflight'){
      let gate={checked:false,allowed:settings.userSessionConnected||settings.canStories};
      if(ownerPublicStoryMode(chatId)){
        const business=await refreshConnection(token,chatId,baseUrl,settings);
        settings=applyOwnerPublicStoryMode(business.settings,chatId);
        const verified=business.live&&business.rights&&Boolean(settings.bc);
        gate=verified?{checked:true,allowed:true,route:'business-public-only',businessPermissionVerified:true,businessPublicOnly:true}:{checked:true,allowed:false,businessPublicOnly:true,reason:'Не удалось подтвердить разрешение бизнес-бота.'};
        console.info('[story-preflight] owner_public_mode',JSON.stringify({verified:!!verified}));
      }else if(settings.userSessionConnected&&userSessionRow?.session_ciphertext){
        try{const creds=await openJson(userSessionRow.session_ciphertext,'session:'+chatId);const result=await preflightUserStory({session:creds.session,ownerId:String(chatId)});gate={checked:true,allowed:true,remaining:Number(result?.countRemains)||null};}
        catch(error){
          const code=storyFailureCode(error);
          if(code==='PREMIUM_ACCOUNT_REQUIRED'&&error.storyPermissionRejectedBeforeUpload===true){
            const business=await refreshConnection(token,chatId,baseUrl,settings);
            settings=business.settings;
            if(business.live&&business.rights&&settings.bc){
              // A verified business permission is not proof Telegram will
              // accept a particular publish. Keep the original audience.
              gate={checked:true,allowed:true,route:'business-public-only',personalCode:code,businessPermissionVerified:true,businessPublicOnly:true};
              console.info('[story-preflight] verified_business_permission');
            }
          }
          if(!gate.businessPermissionVerified)gate={checked:true,allowed:false,code:code||'CHECK_FAILED',reason:telegramOwnerError(error)?.error||(code?friendlyPublishError(code):'Не удалось проверить разрешение Telegram. Повтори проверку.')};
          console.warn('[story-preflight]',JSON.stringify({code:code||'CHECK_FAILED',businessPermissionVerified:!!gate.businessPermissionVerified}));
        }
      }else if(settings.canStories&&settings.bc){
        const business=await refreshConnection(token,chatId,baseUrl,settings);
        settings=business.settings;
        const verified=business.live&&business.rights&&Boolean(settings.bc);
        gate=verified?{checked:true,allowed:true,route:'business-public-only',businessPermissionVerified:true,businessPublicOnly:true}:{checked:true,allowed:false,reason:'Не удалось подтвердить разрешение бизнес-бота.'};
      }
      return res.status(200).json({ok:true,state:{...publicState(settings),publishGate:gate}});
    }
    if (action === 'begin_story_video') {
      if (!settings.userSessionConnected && !settings.canStories) return res.status(409).json({ok:false,error:'Подключи аккаунт Telegram для Stories'});
      const upload=await beginStoryVideoUpload(chatId,Number(body.size),token);
      return res.status(200).json({ok:true,...upload});
    } else if (action === 'story_video_chunk') {
      await storeStoryVideoChunk(chatId,token,body);return res.status(200).json({ok:true});
    } else if (action === 'cancel_story_video') {
      await cancelStoryVideoUpload(chatId,token,body.uploadTicket);return res.status(200).json({ok:true});
    } else if (action === 'set_selected') {
      const selected = parseUsernames(body.usernames);
      settings = {
        ...settings,
        selected,
        audience: selected.length ? 'selected' : (settings.audience === 'selected' ? 'standard' : settings.audience),
        excluded: selected.length ? [] : settings.excluded,
        picking: '',
      };
      await saveSettings(token, chatId, baseUrl, settings);
      res.status(200).json({
        ok: true,
        state: publicState(settings, {
          live: Boolean(settings.bc),
          storyPermission: Boolean(settings.canStories),
          readPermission: Boolean(settings.canReadMessages),
        }),
      });
      return;
    } else if (action === 'set_excluded') {
      const excluded = parseUsernames(body.usernames);
      settings = {
        ...settings,
        excluded,
        audience: excluded.length && !['all', 'contacts'].includes(settings.audience)
          ? 'contacts'
          : settings.audience,
        picking: '',
      };
      await saveSettings(token, chatId, baseUrl, settings);
      res.status(200).json({
        ok: true,
        state: publicState(settings, {
          live: Boolean(settings.bc),
          storyPermission: Boolean(settings.canStories),
          readPermission: Boolean(settings.canReadMessages),
        }),
      });
      return;
    } else if (action === 'publish_story') {
      const refreshed = await refreshConnection(token, chatId, baseUrl, settings);
      settings = refreshed.settings;

      const canPublishBusiness = Boolean(refreshed.live && refreshed.rights && settings.bc);
      const canPublishUserSession = Boolean(settings.userSessionConnected && userSessionRow?.session_ciphertext);
      if (!canPublishBusiness && !canPublishUserSession) {
        res.status(409).json({ ok: false, error: 'Подключи Telegram по QR/номеру или включи управление Stories через Telegram Business' });
        return;
      }
      if(body.privatePwa===true){
        const audience=String(body.confirmedAudience||''),selected=body.confirmedSelected,excluded=body.confirmedExcluded;
        const validList=v=>Array.isArray(v)&&v.length<=MAX_SAVED_USERS&&v.every(x=>typeof x==='string'&&/^[a-zA-Z0-9_]{1,80}$/.test(x))&&new Set(v).size===v.length;
        if(typeof body.confirmedProtect!=='boolean'||(!ownerPublicStoryMode(chatId)&&(!['all','contacts','close','selected'].includes(audience)||!validList(selected)||!validList(excluded)||(audience==='selected'?!selected.length||excluded.length:selected.length)||(!['all','contacts'].includes(audience)&&excluded.length))))return res.status(400).json({ok:false,error:'Проверь выбранную аудиторию и исключения. Настройки не изменены.'});
        settings={...settings,audience,selected,excluded,protect:body.confirmedProtect,picking:''};
      }
      // This authenticated owner explicitly opted into public stories.
      // Old PWA or mini-app payloads may still carry the former contact list.
      settings=applyOwnerPublicStoryMode(settings,chatId);
      if(settings.audience==='standard'&&!body.portalLink)return res.status(409).json({ok:false,error:'Выбери явную аудиторию. Настройки Telegram автоматически не импортируются.'});
      if (settings.picking) return res.status(409).json({ok:false,error:'Заверши выбор аудитории в боте.'});
      if(body.confirmedProtect!==undefined && Boolean(body.confirmedProtect)!==Boolean(settings.protect))return res.status(409).json({ok:false,error:'Настройка защиты изменилась. Проверь её перед публикацией.'});
      if(!ownerPublicStoryMode(chatId)&&body.confirmedAudience && (body.confirmedAudience!==settings.audience || JSON.stringify(body.confirmedSelected||[])!==JSON.stringify(settings.selected||[]) || JSON.stringify(body.confirmedExcluded||[])!==JSON.stringify(settings.excluded||[])))
        return res.status(409).json({ok:false,error:'Аудитория изменилась. Проверь её перед публикацией.'});
      if(settings.processing&&settings.processingAt&&Date.now()-settings.processingAt<340000){
        return res.status(409).json({ok:false,error:'Предыдущая Story ещё обрабатывается. Проверь результат в Telegram через несколько минут.',uncertain:true});
      }
      if(settings.processing&&settings.processingNonce&&settings.processingNonce===body.nonce)return res.status(409).json({ok:false,error:'Предыдущая отправка не подтверждена. Проверь Stories в Telegram прежде чем выбрать файл заново.',uncertain:true});
      if (settings.audience === 'selected' && !settings.selected?.length) {
        res.status(409).json({ ok: false, error: 'Добавь хотя бы одного пользователя в «Только выбранные»' });
        return;
      }
      if (settings.excluded?.length && !['all', 'contacts'].includes(settings.audience)) {
        res.status(409).json({ ok: false, error: 'Исключения работают только для «Все» и «Контакты»' });
        return;
      }

      const mediaType=body.mediaType==='video'?'video':'photo';
      let imageBuffer;
      if(mediaType==='video'){
        if(!body.uploadTicket) return res.status(400).json({ok:false,error:'Выбери видео заново.'});
        if(body.portalLink) return res.status(400).json({ok:false,error:'Portal не поддерживается для видео'});
      }else{
        const encoded = String(body.imageBase64 || '');
        const match = encoded.match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/i);
        if (!match) return res.status(400).json({ok:false,error:'Выбери JPG, PNG, WEBP или видео'});
        imageBuffer=Buffer.from(match[2],'base64');
        if(!imageBuffer.length || imageBuffer.length>2.4*1024*1024) return res.status(413).json({ok:false,error:'Фото слишком большое после подготовки.'});
      }

      const caption = String(body.caption || '').slice(0, 2048);
      const nonce = String(body.nonce || crypto.randomUUID()).slice(0, 120);
      // Clickable Portal areas are opt-in and only supported in Business Bot
      // API standard-audience posts. Reject unsupported requests before writes.
      let portalLink = null;
      if (body.portalLink !== undefined && body.portalLink !== null && body.portalLink !== '') {
        if (settings.audience !== 'standard' || !canPublishBusiness) {
          res.status(409).json({ok:false,error:'Кликабельный Portal пока доступен только для стандартной аудитории Telegram Business. Отключи ссылку или выбери стандартную аудиторию.'});
          return;
        }
        try {
          portalLink = validateStoryPortalLink(body.portalLink, {host:req.headers.host});
        } catch(error) {
          res.status(400).json({ok:false,error:'Недействительная или слишком длинная ссылка Portal. Создай новую в VETO Studio.',code:error.message});
          return;
        }
      }

      if (nonce && settings.lastPublishNonce === nonce && settings.lastStory) {
        res.status(200).json({
          ok: true,
          published: true,
          idempotentReplay: true,
          storyId: String(settings.lastStory),
          transport: 'existing',
          cleanedUsernames: [],
          state: publicState(settings, { live: true, storyPermission: true }),
        });
        return;
      }

      if(String(process.env.VETO_STORAGE_PROVIDER||'').toLowerCase()==='neon'){
        const lease=crypto.randomUUID();if(!await claimStoryLease(chatId,lease))return res.status(409).json({ok:false,error:'Другая операция Telegram ещё выполняется. Подожди немного.',uncertain:true});storyLease=lease;
      }
      const pre = { ...settings, processing: true, processingAt:Date.now(),processingNonce:nonce };
      await saveSettings(token, chatId, baseUrl, pre);
      console.log('[story-publish]',JSON.stringify({stage:'accepted',mediaType,source:body.privatePwa?'pwa':'miniapp'}));

      try {
        let story;
        // Explicit, confirmed public-only action can use the working business
        // publisher immediately, without retrying the rejected personal route.
        const confirmedPublicBusiness=body.privatePwa===true&&body.publicBusinessConfirmed===true&&businessStoryAudienceAllowed(pre.audience,pre.selected,pre.excluded);
        const directBusiness=canPublishBusiness&&(pre.audience==='standard'||!canPublishUserSession||confirmedPublicBusiness||ownerPublicStoryMode(chatId));
        if(directBusiness&&pre.audience!=='standard')assertBusinessStoryAudience(pre.audience,pre.selected,pre.excluded);
        if(mediaType==='video' && directBusiness) imageBuffer=await readStoryVideoUpload(chatId,token,body.uploadTicket);
        // Prefer the verified owner session for explicit audiences, especially
        // contact IDs without usernames. Bot API defaults are not native UI privacy.
        if (directBusiness) {
          story = await publishPhotoStory({
            token,
            businessConnectionId: pre.bc,
            ownerId:String(chatId),
            verificationSession:canPublishUserSession?(await openJson(userSessionRow.session_ciphertext,`session:${chatId}`)).session:undefined,
            imageBuffer,
            mediaType,
            videoEdit: mediaType==='video'?body.videoEdit:undefined,
            caption,
            audience: pre.audience,
            selected: pre.selected,
            excluded: pre.excluded,
            nonce: `${chatId}:${nonce}`,
            protect: pre.protect,
            portalLink,
          });
        } else {
          const decrypted = await openJson(userSessionRow.session_ciphertext, `session:${chatId}`);
          story = await publishWithBusinessFallback({
            businessVerified:canPublishBusiness,
            audience:pre.audience,selected:pre.selected,excluded:pre.excluded,
            publishPersonal:()=>publishPhotoStoryUserSession({
            session: decrypted.session,
            ownerId: String(chatId),
            imageBuffer,
            ...(mediaType==='video'?{loadImageBuffer:()=>readStoryVideoUpload(chatId,token,body.uploadTicket)}:{}),
            mediaType,
            videoEdit: mediaType==='video'?body.videoEdit:undefined,
            caption,
            audience: pre.audience,
            selected: pre.selected,
            excluded: pre.excluded,
            nonce: `${chatId}:${nonce}`,
            protect: pre.protect,
            }),
            publishBusiness:async()=>publishPhotoStory({
              token,businessConnectionId:pre.bc,ownerId:String(chatId),verificationSession:decrypted.session,
              imageBuffer:mediaType==='video'?await readStoryVideoUpload(chatId,token,body.uploadTicket):imageBuffer,
              mediaType,videoEdit:mediaType==='video'?body.videoEdit:undefined,caption,
              audience:pre.audience,selected:pre.selected,excluded:pre.excluded,
              nonce:`${chatId}:${nonce}`,protect:pre.protect,
            }),
          });
        }

        const skippedExcluded = story.skippedExcluded || [];
        const skippedSelected = story.skippedSelected || [];
        const next = {
          ...pre,
          processing: false,
          lastStory: String(story.id),
          lastPublishNonce: nonce,lastFailureNonce:null,lastFailureCode:null,
          lastMessage: null,
          excluded: (pre.excluded || []).filter(username => !skippedExcluded.includes(username)),
          selected: (pre.selected || []).filter(username => !skippedSelected.includes(username)),
        };
        next.history = appendHistory(next, story);
        await saveSettings(token, chatId, baseUrl, next).catch(()=>console.warn('[story-publish] confirmed_menu_save_failed'));
        console.log('[story-publish]',JSON.stringify({stage:'verified',mediaType}));

        const postedAt = new Date();
        const watchHours = Math.max(48, Number(process.env.VIEWER_WATCH_HOURS || 72));
        await trackPublishedStory({
          telegram_user_id: String(chatId),
          story_id: Number(story.id),
          posted_at: postedAt.toISOString(),
          expires_at: new Date(postedAt.getTime() + STORY_PERIOD_SECONDS * 1000).toISOString(),
          watch_until: new Date(postedAt.getTime() + watchHours * 60 * 60 * 1000).toISOString(),
          audience: story.verifiedAudience || next.audience || 'standard',
          protected: Boolean(next.protect),
          active: true,
          last_error: null,
        }).catch(error => {
          console.warn('Mini App Viewer Sync story tracking skipped', error?.message || error);
        });

        if(storyLease){await releaseStoryLease(chatId,storyLease).catch(()=>{});storyLease=null;}
        res.status(200).json({
          ok: true,
          published: true,
          storyId: String(story.id),
          transport: story.transport,
          portalAreaAttached: Boolean(portalLink && story.transport === 'bot-api'),
          verifiedAudience: story.verifiedAudience || next.audience || 'standard',
          cleanedUsernames: [...skippedExcluded, ...skippedSelected],
          state: publicState(next, { live: true, storyPermission: true }),
        });
        return;
      } catch (error) {
        const failureCode=typeof storyFailureCode==='function'?storyFailureCode(error):null;
        console.warn('[story-publish]',JSON.stringify({stage:'failed',mediaType,code:failureCode||'OTHER'}));
        const next = { ...pre, processing: false,lastFailureNonce:nonce,lastFailureCode:failureCode };
        if(mediaType==='video')await cancelStoryVideoUpload(chatId,token,body.uploadTicket).catch(()=>{});
        await saveSettings(token, chatId, baseUrl, next).catch(() => {});
        if(storyLease){await releaseStoryLease(chatId,storyLease).catch(()=>{});storyLease=null;}
        const ownerFailure = telegramOwnerError(error);
        const description = error?.telegram?.description || error?.errorMessage || error?.message || String(error);
        if(!ownerFailure&&failureCode&&failureCode!=='STORY_PUBLISH_RESULT_UNCERTAIN'){
          return res.status(409).json({ok:false,code:failureCode,error:friendlyPublishError(failureCode),uncertain:false});
        }
        res.status(ownerFailure?.status || 500).json({
          ok: false,code:failureCode,
          error: ownerFailure?.error || friendlyPublishError(description),
          uncertain: !ownerFailure && /STORY_PUBLISH_RESULT_UNCERTAIN|timed out|timeout|ECONNRESET|ETIMEDOUT|network/i.test(description),
        });
        return;
      }
    }

    if (action === 'check') {
      const refreshed = await refreshConnection(token, chatId, baseUrl, settings);
      res.status(200).json({
        ok: true,
        state: publicState(refreshed.settings, {
          live: refreshed.live,
          storyPermission: Boolean(refreshed.rights || refreshed.settings.userSessionConnected),
        }),
      });
      return;
    }

    if (action === 'audience') {
      const audience = String(body.value || '');
      const allowed = ['standard', 'all', 'contacts', 'close', 'selected'];
      if (!allowed.includes(audience)) {
        res.status(400).json({ ok: false, error: 'Unsupported audience' });
        return;
      }
      if (audience !== 'standard' && !(process.env.TELEGRAM_API_ID && process.env.TELEGRAM_API_HASH)) {
        res.status(409).json({ ok: false, error: 'Расширенная аудитория пока недоступна' });
        return;
      }
      settings = {
        ...settings,
        audience,
        excluded: ['all', 'contacts'].includes(audience) ? settings.excluded : [],
        picking: '',
      };
      await saveSettings(token, chatId, baseUrl, settings);
    } else if (action === 'protect') {
      settings = { ...settings, protect: Boolean(body.value) };
      await saveSettings(token, chatId, baseUrl, settings);
    } else if (action === 'clear_excluded') {
      settings = { ...settings, excluded: [], picking: '' };
      await saveSettings(token, chatId, baseUrl, settings);
    } else if (action === 'clear_selected') {
      settings = {
        ...settings,
        selected: [],
        audience: settings.audience === 'selected' ? 'standard' : settings.audience,
        picking: '',
      };
      await saveSettings(token, chatId, baseUrl, settings);
    } else if (action === 'picker_selected' || action === 'picker_exclude') {
      const kind = action === 'picker_exclude' ? 'exclude' : 'selected';
      settings = await beginNativePicker(token, chatId, baseUrl, settings, kind);
      res.status(200).json({
        ok: true,
        pickerOpened: true,
        state: publicState(settings),
      });
      return;
    } else if (action === 'reset') {
      settings = {
        ...settings,
        audience: 'standard',
        selected: [],
        excluded: [],
        picking: '',
        pickerMessage: null,
        protect: false,
      };
      await saveSettings(token, chatId, baseUrl, settings);
    } else if (action === 'delete_story') {
      const refreshed = await refreshConnection(token, chatId, baseUrl, settings);
      settings = refreshed.settings;
      const requestedId = Number(body.storyId || settings.lastStory);
      let knownStory = (settings.history || []).find(item => Number(item.id) === requestedId) || null;
      if (body.storyId && !knownStory && Number.isInteger(requestedId) && requestedId > 0) {
        try {
          const durableRows = await listStoryArchive(chatId, 100);
          const durable = durableRows.find(row => Number(row.story_id) === requestedId);
          if (durable) knownStory = durable;
        } catch (error) {
          console.warn('Mini App durable archive ownership check fallback', error?.message || error);
        }
      }
      const canDeleteBusiness = Boolean(refreshed.live && settings.bc);
      const canDeleteUserSession = Boolean(settings.userSessionConnected && userSessionRow?.session_ciphertext);
      if (!canDeleteBusiness && !canDeleteUserSession) {
        res.status(409).json({ ok: false, error: 'Подключение Telegram не найдено' });
        return;
      }
      if (!Number.isInteger(requestedId) || requestedId <= 0) {
        res.status(409).json({ ok: false, error: 'Нет сохранённой Story для удаления' });
        return;
      }
      if (body.storyId && !knownStory && String(settings.lastStory || '') !== String(requestedId)) {
        res.status(404).json({ ok: false, error: 'Этой Story нет в архиве Vetogram' });
        return;
      }
      if (canDeleteBusiness) {
        await tg(token, 'deleteStory', {
          business_connection_id: settings.bc,
          story_id: requestedId,
        });
      } else {
        const decrypted = await openJson(userSessionRow.session_ciphertext, `session:${chatId}`);
        await deleteStoryUserSession({ session: decrypted.session, storyId: requestedId });
      }
      await markStoryDeleted(chatId, requestedId).catch(error => {
        console.warn('Mini App durable archive delete tracking failed', error?.message || error);
      });
      settings = {
        ...settings,
        lastStory: String(settings.lastStory || '') === String(requestedId) ? null : settings.lastStory,
        lastMessage: String(settings.lastStory || '') === String(requestedId) ? null : settings.lastMessage,
        processing: false,
        history: markHistoryDeleted(settings.history, requestedId),
      };
      await saveSettings(token, chatId, baseUrl, settings);
    } else {
      res.status(400).json({ ok: false, error: 'Unknown action' });
      return;
    }

    const refreshed = await refreshConnection(token, chatId, baseUrl, applyOwnerPublicStoryMode(settings,chatId));
    res.status(200).json({
      ok: true,
      state: publicState(refreshed.settings, {
        live: refreshed.live,
        storyPermission: Boolean(refreshed.rights || refreshed.settings.userSessionConnected),
      }),
    });
  } catch (error) {
    console.error('Mini App API error', error?.telegram || error);
    res.status(500).json({
      ok: false,
      error: error?.telegram?.description || error?.message || 'Unexpected error',
    });
  } finally {if(storyLease&&typeof releaseStoryLease==='function')await releaseStoryLease(chatId,storyLease).catch(()=>{});
}

}

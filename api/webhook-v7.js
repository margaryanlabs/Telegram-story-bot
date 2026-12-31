import {claimStoryLease,releaseStoryLease} from '../lib/vetogram-story-lease.js';
import crypto from 'node:crypto';
const CONTROL_BUILD = '20261021-vetogram-identity-v1';
import {publishPhotoStory,publishPhotoStoryUserSession,friendlyPublishError,storyFailureCode,publishWithBusinessFallback,assertBusinessStoryAudience,businessStoryAudienceAllowed,ownerPublicStoryMode,applyOwnerPublicStoryMode} from '../lib/story-app-publisher.js';
import {getViewerSession} from '../lib/viewer-sync-store.js';
import {openJson} from '../lib/viewer-sync-crypto.js';
import {
  trackPublishedStory,
  markStoryDeleted,
  upsertBusinessConnectionState,
} from '../lib/viewer-sync-store.js';
import {
  archiveBusinessMediaVault,
  archiveBusinessMessage,
  archiveDeletedBusinessMessages,
} from '../lib/privacy-business.js';

const PICK_SELECTED = 10101;
const PICK_EXCLUDED = 10102;
const MAX_SAVED_USERS = 100;
const MAX_HISTORY = 12;
const STORY_PERIOD_SECONDS = 86400;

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
    const err = new Error(`${method}: ${data?.description || response.statusText || response.status}`);
    err.telegram = data;
    throw err;
  }
  return data.result;
}

function originFromRequest(req) {
  const h = req.headers['x-forwarded-host'];
  const host = Array.isArray(h) ? h[0] : h || req.headers.host;
  const p = req.headers['x-forwarded-proto'];
  const proto = Array.isArray(p) ? p[0] : p || 'https';
  return `${proto}://${host}`;
}

function normalizeUsername(value) {
  return String(value || '').trim().replace(/^@/, '').replace(/[^a-zA-Z0-9_]/g, '');
}

function parseUsernames(text) {
  return [...new Set(String(text || '')
    .split(/[\s,;]+/)
    .map(normalizeUsername)
    .filter(Boolean))].slice(0, MAX_SAVED_USERS);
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

function appendHistory(settings, story) {
  const record = {
    id: String(story.id),
    ts: Math.floor(Date.now() / 1000),
    audience: settings.audience || 'standard',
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

function markHistoryDeleted(history, storyId) {
  return (history || []).map(item => String(item.id) === String(storyId) ? { ...item, deleted: true } : item);
}

function mtprotoConfigured() {
  return Boolean(process.env.TELEGRAM_API_ID && process.env.TELEGRAM_API_HASH);
}

function audienceLabel(mode, selected = []) {
  if (mode === 'all') return '🌍 Все';
  if (mode === 'contacts') return '👥 Мои контакты';
  if (mode === 'close') return '⭐ Близкие друзья';
  if (mode === 'selected') return `🎯 Выбранные (${selected.length})`;
  return '⚡ Стандарт Telegram';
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
    history: [],
    processing: false,
    protect: false,
  };
}

function publicStorySettings(settings){
  return {...settings,audience:'all',selected:[],excluded:[],picking:'',pickerMessage:null};
}
const PUBLIC_STORY_MODE_TEXT=`🌍 Публичная публикация включена.

Отправь фото или видео — историю смогут увидеть все. После публикации открой свою историю в Telegram и измени аудиторию. Настройки сохранятся для следующих отправок.`;
function inlineMenu(settings = {}, origin = '') {
  const active = settings.audience || 'standard';
  const mark = (mode, label) => active === mode ? `✅ ${label}` : label;
  const exc = settings.excluded?.length || 0;
  const ready = Boolean(settings.canStories || settings.userSessionConnected || settings.audience!=='standard');
  // A Business connection is NOT needed just to read chats through an authorized
  // personal session. Put both user journeys above the unrelated Stories controls.
  const chatPathButtons = origin ? [
    [{text:'VETOGRAM Private · приложение',url:new URL('/private/index.html',origin).toString()}],
    [{ text: '💬 Мои чаты · номер / QR', web_app: { url: ghostAppUrl(origin, { screen:'telegram' }) } }],
    [{ text: '↶ Anti-Delete · подключить', web_app: { url: ghostAppUrl(origin, { screen:'privacy' }) } }],
  ] : [
    [{ text: '💬 Как открыть мои чаты', callback_data: 'view:live-chats' }],
    [{ text: '↶ Как включить Anti-Delete', callback_data: 'view:archive-guide' }],
  ];

  if (!ready) {
    return {
      inline_keyboard: [
        ...chatPathButtons,
        [{text:'🌍 Публиковать публично',callback_data:'pub:all'}],
        ...(!settings.ownerPublicStoryMode?[
          [{text:'Мои контакты',callback_data:'aud:contacts'},{text:'Близкие друзья',callback_data:'aud:close'}],
          [{text:'Все',callback_data:'aud:all'},{text:'Выбранные',callback_data:'pick:selected'}],
        ]:[]),
        [{ text: '⌁ Аккаунт и Stories · подключение', callback_data: 'view:connect' }],
        ...(origin ? [[
          { text: '↶ Посмотреть сохранённые удаления', web_app: { url: ghostAppUrl(origin, { screen:'chats', filter:'deleted' }) } },
        ]] : []),
        [{ text: '✅ Я подключил — проверить', callback_data: 'connect:check' }],
        [{ text: '📸 Как это работает', callback_data: 'view:howto' }],
      ],
    };
  }

  const connectionText = settings.canStories?'✓ Telegram Business':'Проверить подключение';
  return {
    inline_keyboard: [
      ...chatPathButtons,
      [{text:businessStoryAudienceAllowed(active,[],settings.excluded||[])?'✓ Публичная публикация':'🌍 Публиковать публично',callback_data:'pub:all'}],
      ...(!settings.ownerPublicStoryMode?[
      [
        { text: mark('all', '🌍 Все'), callback_data: 'aud:all' },
        { text: mark('contacts', '👥 Мои контакты'), callback_data: 'aud:contacts' },
      ],
      [
        { text: mark('close', '⭐ Близкие друзья'), callback_data: 'aud:close' },
        { text: mark('selected', `🎯 Выбранные${settings.selected?.length ? ` (${settings.selected.length})` : ''}`), callback_data: 'pick:selected' },
      ],
      [
        { text: `🚫 Исключить${exc ? ` (${exc})` : ''}`, callback_data: 'pick:exclude' },
        { text: '🧹 Очистить', callback_data: 'exclude:clear' },
      ],
      ]:[]),
      [
        { text: settings.protect ? '🛡 Защита: ВКЛ' : '🛡 Защита: ВЫКЛ', callback_data: 'protect:toggle' },
        { text: settings.lastStory ? '🗑 Удалить Story' : '🗑 Нет Story', callback_data: 'story:delete' },
      ],
      [{ text: connectionText, callback_data: 'view:connect' }],
      ...(origin ? [[
        { text: '🛡 Privacy', web_app: { url: ghostAppUrl(origin, { screen:'privacy' }) } },
        { text: '↶ Удалённые', web_app: { url: ghostAppUrl(origin, { screen:'chats', filter:'deleted' }) } },
      ]] : []),
      [
        { text: '📊 Настройки', callback_data: 'view:settings' },
      ],
      [{ text: '📸 Как публиковать', callback_data: 'view:howto' }],
    ],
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

async function getStoredSettings(token, chatId) {
  try {
    const menu = await tg(token, 'getChatMenuButton', { chat_id: chatId });
    if (menu?.type === 'web_app' && menu?.web_app?.url) {
      const url = new URL(menu.web_app.url);
      const bc = url.searchParams.get('bc') || null;
      const canStoriesParam = url.searchParams.get('cs');
      const canReadMessagesParam = url.searchParams.get('cr');
      return applyOwnerPublicStoryMode({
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
        history: decodeHistory(url.searchParams.get('hist')),
        processing: url.searchParams.get('pr') === '1',
        processingAt:Number(url.searchParams.get('prt')||0),processingNonce:url.searchParams.get('prn')||null,
        lastPublishNonce:url.searchParams.get('pn')||null,
        protect: url.searchParams.get('prot') === '1',
      },chatId);
    }
  } catch {}
  return applyOwnerPublicStoryMode(defaultSettings(),chatId);
}

async function saveSettings(token, chatId, origin, settings) {
  settings=applyOwnerPublicStoryMode(settings,chatId);
  const url = new URL('/studio.html', origin);
  url.searchParams.set('v', CONTROL_BUILD);
  url.searchParams.set('cs', settings.canStories ? '1' : '0');
  if (settings.bc) {
    url.searchParams.set('bc', settings.bc);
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
  if (settings.history?.length) url.searchParams.set('hist', encodeHistory(settings.history));
  if(settings.lastPublishNonce)url.searchParams.set('pn',settings.lastPublishNonce);
  if (settings.processing) {url.searchParams.set('pr', '1');if(settings.processingAt)url.searchParams.set('prt',String(settings.processingAt));if(settings.processingNonce)url.searchParams.set('prn',settings.processingNonce);}
  if (settings.protect) url.searchParams.set('prot', '1');

  await tg(token, 'setChatMenuButton', {
    chat_id: chatId,
    menu_button: {
      type: 'web_app',
      text: 'Vetogram',
      web_app: { url: url.toString() },
    },
  });
}

async function clearReplyKeyboard(token, chatId) {
  try {
    const m = await tg(token, 'sendMessage', {
      chat_id: chatId,
      text: '·',
      disable_notification: true,
      reply_markup: { remove_keyboard: true },
    });
    if (m?.message_id) {
      await tg(token, 'deleteMessage', { chat_id: chatId, message_id: m.message_id }).catch(() => {});
    }
  } catch {}
}

function homeText(settings) {
  const firstRun = 'VETOGRAM Private\n\nВыбери аудиторию и отправь фото или видео сюда — история публикуется прямо из чата.\n\nАудитория: '+audienceLabel(settings.audience,settings.selected)+(settings.excluded?.length?'\nИсключено: '+settings.excluded.length:'')+'\n\nПриложение открывается отдельно. Для входа по номеру или QR Telegram Business не нужен.\nAnti-Delete — для автоматического получения новых сообщений из выбранных чатов. Ранее удалённые сообщения восстановить нельзя.';

  if (!settings.bc) return firstRun;

  if (!settings.canStories) {
    return firstRun + '\n\n✓ Business-бот подключён. Для работы архива отправь тестовое сообщение из выбранного личного чата. Право управлять Stories здесь не требуется.';
  }

  const excluded = settings.excluded?.length
    ? `\n🚫 Не увидят Stories: ${settings.excluded.map(u => `@${u}`).join(', ')}`
    : '';
  return firstRun + `\n\n📸 Stories также подключены · ${audienceLabel(settings.audience, settings.selected)}${excluded}`;
}

function settingsText(settings, live = null) {
  let connection = settings.bc
    ? (settings.canStories ? '✅ активно, Stories разрешены' : '⚠️ подключено, но без доступа к Stories')
    : '⚪ ID подключения ещё не получен';
  if (live === false) connection = '❌ неактивно';
  return `📊 Vetogram\n\n👁 Аудитория: ${audienceLabel(settings.audience, settings.selected)}\n🚫 Исключения: ${settings.excluded?.length ? settings.excluded.map(u => `@${u}`).join(', ') : 'нет'}\n🛡 Защита от пересылки/сохранения: ${settings.protect ? '✅ ВКЛ' : '❌ ВЫКЛ'}\n🔌 Telegram: ${connection}\n↶ Business для Anti-Delete: ${settings.bc ? '✓ бот подключён; проверь выбранные чаты тестовым сообщением' : '○ не подключён'}\nℹ Право «отмечать прочитанным»: ${settings.canReadMessages ? 'разрешено' : 'не выдано (для архива не нужно)'}\n🧠 Расширенная приватность: ${mtprotoConfigured() ? '✅ готова' : '❌ не настроена'}\n\nНастройки сохраняются для следующих Stories.`;
}

function connectText(settings, live = null) {
  if (settings.bc && live !== false) {
    return '✓ Telegram Business-бот подключён.\n\n'
      + '↶ Anti-Delete: разреши боту выбранные личные переписки в Telegram → Настройки → Telegram для бизнеса → Чат-боты. Для проверки отправь из такого чата НОВОЕ сообщение и посмотри в Vetogram Inbox.\n\n'
      + '💬 Живые чаты в Vetogram открываются отдельно через свой номер + код или QR.\n\n'
      + (settings.canStories ? '📸 Stories: управление тоже разрешено.' : '📸 Разрешение на Stories необязательно для архива.');
  }

  return '💬 ЖИВЫЕ ЧАТЫ\nОткрой Mini App → «Мои чаты» → номер + код Telegram или QR. Business для этого не нужен.\n\n'
    + '↶ АВТОСОХРАНЕНИЕ И ANTI-DELETE\nОткрой Mini App → «Anti-Delete» или Telegram → Настройки → Telegram для бизнеса → Чат-боты → добавь @Vetotg_bot → выбери личные чаты.\n\n'
    + 'Можно пользоваться только одним способом или обоими. Не отправляй коды боту.';
}

function howToText(settings) {
  if (!settings.bc || !settings.canStories) {
    return '◉ Как работает Vetogram\n\n1. Открываешь Mini App и подключаешь свой Telegram через QR или номер.\n2. Vetogram хранит только зашифрованную пользовательскую сессию после успешного входа.\n3. Через Account Link работают Stories и Intelligence.\n4. Telegram Business подключается отдельно и только если нужны Anti-Delete, Edit History или Smart Inbox.\n5. В Connection Center всегда видно, какой доступ реально активен.\n\nОсновной вход больше не требует Telegram Business.';
  }

  return `◉ Vetogram\n\n📸 Stories: выбери аудиторию и отправь фото или видео или публикуй из Mini App.\n🛡 Privacy: открой Mini App → Privacy; нужен доступ к сообщениям в Telegram Business.\n👁 Intelligence: подключается отдельно для viewer analytics и alerts.\n💬 Chats: Vetogram archive, поиск, edits и deleted messages.\n\nСейчас аудитория Stories: ${audienceLabel(settings.audience, settings.selected)}.`;
}

async function editPanel(token, chatId, messageId, text, settings, origin = '') {
  try {
    await tg(token, 'editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      disable_web_page_preview: true,
      reply_markup: inlineMenu(settings, origin),
    });
    return messageId;
  } catch (error) {
    if (/message is not modified/i.test(error?.message || '')) return messageId;
    throw error;
  }
}

async function showPanel(token, chatId, origin, settings, text = null, preferredMessageId = null) {
  const target = preferredMessageId || settings.panel;
  if (target) {
    try {
      const id = await editPanel(token, chatId, target, text || homeText(settings), settings, origin);
      const next = { ...settings, panel: id };
      await saveSettings(token, chatId, origin, next);
      return next;
    } catch {}
  }

  const message = await tg(token, 'sendMessage', {
    chat_id: chatId,
    text: text || homeText(settings),
    disable_notification: true,
    disable_web_page_preview: true,
    reply_markup: inlineMenu(settings, origin),
  });
  const next = { ...settings, panel: message.message_id };
  await saveSettings(token, chatId, origin, next);
  return next;
}

async function showFreshPanel(token, chatId, origin, settings, text = null) {
  // Explicit slash commands must produce visible feedback next to the user's command.
  // Reusing an older editable panel can make the bot look dead when that panel is days above.
  const fresh = { ...settings, panel: null };
  await saveSettings(token, chatId, origin, fresh);
  return showPanel(token, chatId, origin, fresh, text);
}

async function removePicker(token, chatId, settings) {
  await clearReplyKeyboard(token, chatId);
  if (settings.pickerMessage) {
    await tg(token, 'deleteMessage', { chat_id: chatId, message_id: settings.pickerMessage }).catch(() => {});
  }
}

async function beginNativePicker(token, chatId, origin, settings, kind) {
  if (kind === 'exclude' && !['all', 'contacts'].includes(settings.audience)) {
    return showPanel(token, chatId, origin, settings, '⚠️ Исключения работают для режимов «🌍 Все» и «👥 Мои контакты». Выбери один из них, затем нажми «🚫 Исключить».', settings.panel);
  }

  await clearReplyKeyboard(token, chatId);
  const prompt = await tg(token, 'sendMessage', {
    chat_id: chatId,
    text: kind === 'exclude'
      ? `🚫 Добавь людей, которым Story показывать НЕ надо.\n\nСейчас исключено: ${settings.excluded?.length || 0}. Telegram даёт выбрать до 10 за один раз — можно открывать выбор повторно и добавлять ещё.`
      : `🎯 Добавь людей, которым нужно показать Story.\n\nСейчас выбрано: ${settings.selected?.length || 0}. Telegram даёт выбрать до 10 за один раз — можно открывать выбор повторно и добавлять ещё.`,
    disable_notification: true,
    reply_markup: userPicker(kind),
  });
  const next = { ...settings, picking: kind, pickerMessage: prompt.message_id };
  await saveSettings(token, chatId, origin, next);
  return next;
}

async function refreshConnection(token, chatId, origin, settings) {
  if (!settings.bc) return { settings: { ...settings, canStories: false, canReadMessages: false }, live: false, rights: false, readRights: false };
  try {
    const connection = await tg(token, 'getBusinessConnection', { business_connection_id: settings.bc });
    const live = Boolean(connection?.is_enabled);
    const rights = Boolean(connection?.rights?.can_manage_stories);
    const readRights = Boolean(connection?.rights?.can_read_messages);
    if (!live) {
      const next = { ...settings, bc: null, canStories: false, canReadMessages: false };
      await saveSettings(token, chatId, origin, next);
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
      await saveSettings(token, chatId, origin, next);
    }
    return { settings: next, live: true, rights, readRights };
  } catch (error) {
    // A temporary Telegram API failure is NOT proof that Business rights were
    // revoked. Clearing them here silently disabled Privacy and its archive.
    console.warn('Vetogram Business verification deferred', error?.message || String(error));
    return {
      settings,
      live: Boolean(settings.bc),
      rights: Boolean(settings.canStories),
      readRights: Boolean(settings.canReadMessages),
      verificationDeferred: true,
    };
  }
}

async function persistBusinessConnection(token, origin, connection, { notify = false } = {}) {
  const chatId = connection?.user_chat_id;
  const ownerUserId = connection?.user?.id;
  if (!chatId || !ownerUserId || !connection?.id)
    throw new Error('BUSINESS_CONNECTION_OWNER_UNVERIFIED');

  const settings = await getStoredSettings(token, chatId);
  const live = Boolean(connection?.is_enabled);
  // An old connection's delayed disable event must not clear a newer ID.
  if (!live && settings.bc && String(settings.bc) !== String(connection.id)) return settings;
  const rights = Boolean(connection?.rights?.can_manage_stories);
  const readRights = Boolean(connection?.rights?.can_read_messages);
  const next = {
    ...settings,
    bc: live ? connection.id : null,
    canStories: live && rights,
    canReadMessages: live && readRights,
    processing: false,
    ...(live && rights ? { picking: '', pickerMessage: null } : {}),
  };

  await saveSettings(token, chatId, origin, next);
  await upsertBusinessConnectionState({
    // Database and signed Mini App use User.id, not the chat with the bot.
    telegramUserId: ownerUserId,
    businessConnectionId: live ? connection.id : null,
    isEnabled: live,
    canManageStories: live && rights,
    canReadMessages: live && readRights,
    source: notify ? 'business_connection_update' : 'business_activity_recovery',
    lastVerifiedAt: new Date().toISOString(),
  });

  console.log('Vetogram business connection sync', {
    chat_id: chatId,
    connection_present: Boolean(connection?.id),
    enabled: live,
    can_manage_stories: rights,
    can_read_messages: readRights,
    source: notify ? 'business_connection_update' : 'business_activity_recovery',
  });

  if (notify) {
    const text = live
      ? connectText(next, true)
      : '⚠️ Vetogram отключён от Telegram Business. Подключи бота снова, чтобы публиковать Stories.';
    await showFreshPanel(token, chatId, origin, next, text);
  }

  return next;
}

function ghostAppUrl(origin, options = {}) {
  const url = new URL('/studio.html', origin);
  url.searchParams.set('v', CONTROL_BUILD);

  const chatId = options.chatId ? String(options.chatId) : '';
  const messageId = Number(options.messageId || 0);
  const mode = String(options.mode || '');
  const filter = String(options.filter || '');

  url.searchParams.set('screen', chatId ? 'chats' : (options.screen || 'privacy'));
  if (chatId) url.searchParams.set('chat', chatId);
  if (messageId > 0) url.searchParams.set('message', String(messageId));
  if (mode) url.searchParams.set('mode', mode);
  if (filter) url.searchParams.set('filter', filter);
  return url.toString();
}

function ghostMessagePreview(row = {}) {
  const value = row.text_content || row.caption || (row.media_type ? `[${row.media_type}]` : 'Сообщение');
  return String(value || 'Сообщение').replace(/\s+/g, ' ').trim().slice(0, 180);
}

async function sendGhostDeleteAlert(token, ownerChatId, origin, events = [], settings = {}, mediaRecoveryResults = [], deletedMessageCount = 0) {
  // Incoming AND owner-sent messages are preserved when captured ahead of deletion.
  // Never tell the user a saved outgoing voice/file is missing solely because
  // the message was sent by the owner.
  const stored = (Array.isArray(events) ? events : []).filter(Boolean);
  const visible = stored.slice(0, 5);
  if (!ownerChatId || (!stored.length && deletedMessageCount <= 0)) return false;

  const lines = visible.map(event => {
    const sender = event.direction === 'outgoing' ? 'Вы' : (event.sender || event.chatTitle || 'Telegram user');
    const preview = String(event.preview || 'Сообщение').replace(/\s+/g, ' ').trim().slice(0, 180);
    return `• ${sender}: ${preview}`;
  });

  const extra = stored.length > visible.length
    ? `\n+ ещё ${stored.length - visible.length}`
    : '';
  const unseenCount = Math.max(0, Number(deletedMessageCount || 0) - stored.length);
  const unseenNote = unseenCount && stored.length
    ? `\n\n⚠ Для ${unseenCount} ${unseenCount === 1 ? 'удалённого сообщения' : 'удалённых сообщений'} копии в Vetogram Vault нет. Восстановить их содержимое задним числом нельзя.`
    : '';
  const copyNote = stored.length
    ? 'Копия доступных сообщений сохранена в Vetogram Vault.'
    : 'Telegram сообщил об удалении. У Vetogram нет ранее сохранённой копии содержания.';

  const mediaResults = Array.isArray(mediaRecoveryResults) ? mediaRecoveryResults : [];
  const mediaRecovered = mediaResults.filter(item => item?.archived).length;
  const mediaStatus = mediaResults.length
    ? mediaRecovered === mediaResults.length
      ? `\n\n▣ Media Vault: сохранено ${mediaRecovered}/${mediaResults.length}`
      : `\n\n⚠ Media Vault: сохранено ${mediaRecovered}/${mediaResults.length}. Текст и метаданные Vetogram Privacy всё равно сохранены.`
    : '';

  await tg(token, 'sendMessage', {
    chat_id: ownerChatId,
    text: `👻 Anti-Delete\n\nTelegram сообщил об удалении ${Number(deletedMessageCount || stored.length)} сообщени${Number(deletedMessageCount || stored.length) === 1 ? 'я' : 'й'}.\n${lines.join('\n')}${extra}\n\n${copyNote}${unseenNote}${mediaStatus}`,
    disable_notification: false,
    reply_markup: {
      inline_keyboard: [
        ...(settings?.ghostFocus !== false && visible[0]?.chatId && visible[0]?.messageId
          ? [[{
              text: '👻 Открыть это удалённое',
              web_app: {
                url: ghostAppUrl(origin, {
                  chatId: visible[0].chatId,
                  messageId: visible[0].messageId,
                  mode: 'focus',
                }),
              },
            }]]
          : []),
        [{
          text: '↶ Все удалённые',
          web_app: { url: ghostAppUrl(origin, { screen:'chats', filter:'deleted' }) },
        }],
      ],
    },
  });
  return true;
}

async function sendGhostEditAlert(token, ownerChatId, origin, row = {}, settings = {}) {
  if (!ownerChatId || !row || row.direction === 'outgoing') return false;
  const sender = row.sender_display_name || (row.sender_username ? `@${row.sender_username}` : null) || row.chat_title || 'Telegram user';
  await tg(token, 'sendMessage', {
    chat_id: ownerChatId,
    text: `✏️ Edit History\n\n${sender} изменил сообщение:\n${ghostMessagePreview(row)}\n\nВерсия сохранена в Vetogram Vault.`,
    disable_notification: false,
    reply_markup: {
      inline_keyboard: [
        ...(settings?.ghostFocus !== false && row?.chat_id && row?.message_id
          ? [[{
              text: '✏️ Открыть это изменение',
              web_app: {
                url: ghostAppUrl(origin, {
                  chatId: row.chat_id,
                  messageId: row.message_id,
                  mode: 'edit',
                }),
              },
            }]]
          : []),
        [{
          text: '≋ Все изменённые',
          web_app: { url: ghostAppUrl(origin, { screen:'chats', filter:'edited' }) },
        }],
      ],
    },
  });
  return true;
}

async function sendAppShortcut(token, chatId, origin, screen, text, buttonText) {
  const url = new URL('/studio.html', origin);
  url.searchParams.set('v', CONTROL_BUILD);
  url.searchParams.set('screen', screen);
  await tg(token, 'sendMessage', {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    reply_markup: {
      inline_keyboard: [[{ text: buttonText, web_app: { url: url.toString() } }]],
    },
  });
}

function businessConnectionIdFromActivity(update) {
  return update?.business_message?.business_connection_id
    || update?.edited_business_message?.business_connection_id
    || update?.deleted_business_messages?.business_connection_id
    || null;
}

async function downloadTelegramFile(token, fileId) {
  let file; try{file=await tg(token,'getFile',{file_id:fileId});}catch(error){if(/file is too big/i.test(error.message))throw Error('Telegram Bot API не скачивает файлы больше 20 МБ. Загрузи исходное видео через Mini App или отправь до 20 МБ.');throw error;}
  const response = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`,{signal:AbortSignal.timeout(45000)});
  if (!response.ok) throw new Error(`Не удалось скачать изображение: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

function sharedUsernames(usersShared) {
  return [...new Set((usersShared?.users || []).filter(u=>/^\d{1,20}$/.test(String(u.user_id||''))).map(u=>'id_'+u.user_id+(u.username?'_'+normalizeUsername(u.username):'')))];
}

function friendlyError(description = '') {
  const d = String(description);
  if (/PREMIUM_ACCOUNT_REQUIRED/i.test(d)) return 'Telegram требует Premium для этой публикации на данном аккаунте.';
  if (/STORIES_TOO_MUCH/i.test(d)) return 'Достигнут лимит активных Stories. Удали одну Story или дождись, пока старая истечёт.';
  if (/STORY_SEND_FLOOD_WEEKLY/i.test(d)) return 'Достигнут недельный лимит Stories для этого аккаунта.';
  if (/STORY_SEND_FLOOD_MONTHLY/i.test(d)) return 'Достигнут месячный лимит Stories для этого аккаунта.';
  if (/STORY_SEND_FLOOD|FLOOD_WAIT/i.test(d)) return 'Telegram временно ограничил публикации. Нужно подождать до окончания лимита.';
  if (/BUSINESS_CONNECTION_INVALID|Business connection is disabled/i.test(d)) return 'Подключение Vetogram устарело или отключено. Переподключи бота в «Автоматизация чатов».';
  if (/can_manage_stories|Нет права/i.test(d)) return 'Нет разрешения «Управление историями». Включи его в «Автоматизация чатов».';
  if (/PHOTO_INVALID_DIMENSIONS|IMAGE_PROCESS_FAILED|Input buffer contains unsupported image format/i.test(d)) return 'Telegram не принял изображение. Попробуй JPG, PNG или WEBP.';
  if (/USERNAME_NOT_OCCUPIED|USERNAME_INVALID/i.test(d)) return 'Один из сохранённых usernames больше не существует. Vetogram очистит такие записи при следующей публикации.';
  if (/STORY_PRIVACY_INVALID|PRIVACY/i.test(d)) return 'Telegram не принял выбранную аудиторию. Попробуй заново выбрать людей.';
  if (/STORY_ID_INVALID|STORY_NOT_FOUND/i.test(d)) return 'Последняя Story уже удалена или больше недоступна.';
  if (/BOT_METHOD_INVALID.*CanSendStory/i.test(d)) return 'Внутренняя проверка Telegram была недоступна для business-бота. Vetogram уже исправлен — отправь фото ещё раз.';
  if (/BOT_ACCESS_FORBIDDEN/i.test(d)) return 'Telegram запретил эту операцию через текущее Business-подключение.';
  return d;
}

function isSupportedImageDocument(message) {
  const mime = String(message?.document?.mime_type || '').toLowerCase();
  return Boolean(message?.document?.file_id && ['image/jpeg', 'image/png', 'image/webp'].includes(mime));
}

function extractImage(message) {
  if(message.video?.file_id || (message.document?.file_id && /^video\//i.test(message.document.mime_type||''))){
    const video=message.video||message.document;
    return {fileId:video.file_id,caption:message.caption||'',mediaType:'video'};
  }
  if (message.photo?.length) {
    return {
      fileId: message.photo[message.photo.length - 1].file_id,
      caption: message.caption || '',
    };
  }
  if (isSupportedImageDocument(message)) {
    return {
      fileId: message.document.file_id,
      caption: message.caption || '',
    };
  }
  return null;
}

async function resetSettings(token, chatId, origin, settings) {
  const next = {
    ...defaultSettings(),
    bc: settings.bc,
    canStories: settings.canStories,
    panel: settings.panel,
    history: settings.history || [],
  };
  await saveSettings(token, chatId, origin, next);
  return next;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.status(200).json({ ok: true, service: 'telegram-story-bot-v7' });
    return;
  }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    res.status(500).json({ ok: false, error: 'TELEGRAM_BOT_TOKEN is not configured' });
    return;
  }

  const expectedSecret = crypto.createHash('sha256').update(token).digest('hex').slice(0, 32);
  if (req.headers['x-telegram-bot-api-secret-token'] !== expectedSecret) {
    res.status(401).json({ ok: false, error: 'Invalid webhook secret' });
    return;
  }

  let update = req.body;
  if (typeof update === 'string') {
    try { update = JSON.parse(update); } catch {
      res.status(400).json({ ok: false, error: 'Invalid JSON' });
      return;
    }
  }
  const origin = originFromRequest(req);
  let storyLease=null,storyLeaseOwner=null;

  try {
    const activityConnectionId = businessConnectionIdFromActivity(update);
    // Message and delete handlers below already resolve the live connection.
    // The previous unconditional recovery performed extra Telegram + store
    // writes on EVERY message, delaying capture until its timeout expired.
    const privacyActivity = Boolean(update?.business_message
      || update?.edited_business_message || update?.deleted_business_messages);
    if (activityConnectionId && !privacyActivity) {
      try {
        const connection = await tg(token, 'getBusinessConnection', { business_connection_id: activityConnectionId });
        await persistBusinessConnection(token, origin, connection, { notify: false });
      } catch (error) {
        console.warn('Vetogram business activity recovery failed', error?.telegram || error?.message || error);
      }
    }

    if (update?.business_connection) {
      try {
        await persistBusinessConnection(token, origin, update.business_connection, { notify: true });
      } catch {
        res.setHeader('Retry-After','2');
        res.status(503).json({ok:false,error:'business_connection_store_unavailable',retryable:true});
        return;
      }
      res.status(200).json({ ok: true, business_connection_synced: true });
      return;
    }

    const privacyBusinessMessage = update?.business_message || update?.edited_business_message;
    if (privacyBusinessMessage) {
      const connectionId = privacyBusinessMessage.business_connection_id;
      let result = null;
      let captureError = null;
      try {
        const connection = await tg(token, 'getBusinessConnection', {
          business_connection_id: connectionId,
        });
        // Revoked Business access is a terminal condition, not an archive
        // transport failure. Acknowledge the event without retaining content.
        if (connection?.is_enabled === false) {
          res.status(200).json({ok:true,privacy_message_ignored:'business_connection_disabled'});
          return;
        }
        if (connection?.is_enabled !== true) throw new Error('BUSINESS_CONNECTION_STATE_UNVERIFIED');
        result = await archiveBusinessMessage(
          connection,
          privacyBusinessMessage,
          update?.edited_business_message ? 'edit' : 'new',
        );

        if (
          result?.captured
          && result?.settings?.antiDelete
          && result?.row?.media_file_id
        ) {
          result.mediaVault = await archiveBusinessMediaVault(token, result.row);
        }

        if (
          update?.edited_business_message
          && result?.captured
          && result?.settings?.editHistory
          && result?.settings?.notifyEdits !== false
          && result?.row?.direction !== 'outgoing'
        ) {
          result.editAlertSent = await sendGhostEditAlert(
            token,
            connection?.user_chat_id,
            origin,
            result.row,
            result.settings,
          ).catch(error => {
            console.warn('Vetogram Ghost edit alert skipped', error?.message || error);
            return false;
          });
        }
      } catch (error) {
        // Report a transient archive failure so Telegram can safely redeliver.
        console.warn('Vetogram privacy message capture skipped', {
          connection_id: connectionId || null,
          message_id: privacyBusinessMessage.message_id || null,
          error: error?.message || String(error),
        });
        captureError = error;
      }

      if (captureError) {
        // Do not acknowledge an unpersisted message: Telegram retries the
        // same update, and the archive's (owner, chat, message) key is idempotent.
        res.setHeader('Retry-After', '2');
        res.status(503).json({ ok: false, error: 'privacy_message_archive_unavailable', retryable: true });
        return;
      }
      res.status(200).json({
        ok: true,
        privacy_message_captured: Boolean(result?.captured),
        media_vault_archived: Boolean(result?.mediaVault?.archived),
        edited: Boolean(update?.edited_business_message),
        edit_alert_sent: Boolean(result?.editAlertSent),
      });
      return;
    }

    if (update?.deleted_business_messages) {
      const deleted = update.deleted_business_messages;
      let result = null;
      let captureError = null;
      try {
        const connection = await tg(token, 'getBusinessConnection', {
          business_connection_id: deleted.business_connection_id,
        });
        if (connection?.is_enabled === false) {
          res.status(200).json({ok:true,privacy_delete_ignored:'business_connection_disabled'});
          return;
        }
        if (connection?.is_enabled !== true) throw new Error('BUSINESS_CONNECTION_STATE_UNVERIFIED');
        result = await archiveDeletedBusinessMessages(connection, deleted);

        if (result?.retained && Array.isArray(result?.mediaRecovery) && result.mediaRecovery.length) {
          const recovery = [];
          for (const row of result.mediaRecovery.slice(0, 3)) {
            recovery.push(await archiveBusinessMediaVault(token, row).catch(error => ({
              archived: false,
              reason: error?.message || String(error),
            })));
          }
          result.mediaRecoveryResults = recovery;
        }

        if (
          result?.retained
          && result?.settings?.notifyDeletes !== false
          // A replayed webhook has no newly tombstoned messages. Never
          // notify again merely because the original update listed IDs.
          // Missing uncaptured messages are not proof of a stored copy.
          && Array.isArray(result?.events)
          && result.events.length > 0
        ) {
          result.alertSent = await sendGhostDeleteAlert(
            token,
            connection?.user_chat_id,
            origin,
            result.events,
            result.settings,
            result.mediaRecoveryResults,
            deleted.message_ids.length,
          ).catch(error => {
            console.warn('Vetogram Ghost delete alert skipped', error?.message || error);
            return false;
          });
        }
      } catch (error) {
        console.warn('Vetogram privacy delete capture skipped', {
          connection_id: deleted.business_connection_id || null,
          chat_id: deleted.chat?.id || null,
          message_count: deleted.message_ids?.length || 0,
          error: error?.message || String(error),
        });
        captureError = error;
      }

      if (captureError) {
        res.setHeader('Retry-After', '2');
        res.status(503).json({ ok: false, error: 'privacy_delete_archive_unavailable', retryable: true });
        return;
      }
      res.status(200).json({
        ok: true,
        privacy_delete_captured: Boolean(result?.affected),
        // "retained" describes THIS update, not merely the user's
        // Anti-Delete preference. A replay has no newly archived deletion.
        retained: Boolean(result?.retained && Number(result?.affected || 0)>0),
        retention_enabled: Boolean(result?.retained),
        affected: Number(result?.affected || 0),
        alert_sent: Boolean(result?.alertSent),
        media_recovery_attempted: Array.isArray(result?.mediaRecoveryResults) ? result.mediaRecoveryResults.length : 0,
        media_recovered: Array.isArray(result?.mediaRecoveryResults)
          ? result.mediaRecoveryResults.filter(item => item?.archived).length
          : 0,
      });
      return;
    }

    if (update?.callback_query) {
      const q = update.callback_query;
      const chatId = q.message?.chat?.id;
      const messageId = q.message?.message_id;
      const action = String(q.data || '');
      if (!chatId || !messageId || q.message?.chat?.type!=='private' || String(q.from?.id)!==String(chatId)) {
        res.status(200).json({ ok: true, ignored: true });
        return;
      }
      await tg(token, 'answerCallbackQuery', { callback_query_id: q.id }).catch(() => {});
      let settings = await getStoredSettings(token, chatId);
      settings = { ...settings, panel: messageId };
      await saveSettings(token, chatId, origin, settings);

      if(ownerPublicStoryMode(chatId)&&(action.startsWith('aud:')||['pick:selected','pick:exclude','exclude:clear'].includes(action))){
        const next=applyOwnerPublicStoryMode(settings,chatId);
        await showPanel(token,chatId,origin,next,PUBLIC_STORY_MODE_TEXT,messageId);
      }else if(action==='pub:all'){
        if(settings.processing&&settings.processingAt&&Date.now()-settings.processingAt<340000){await showPanel(token,chatId,origin,settings,'Дождись завершения предыдущей публикации.',messageId);res.status(200).json({ok:false,busy:true});return;}
        const next=publicStorySettings(settings);
        await saveSettings(token,chatId,origin,next);
        await showPanel(token,chatId,origin,next,PUBLIC_STORY_MODE_TEXT,messageId);
      }else if (action.startsWith('aud:')) {
        const audience = action.slice(4);
        const allowed = ['all', 'contacts', 'close', 'standard'];
        if (!allowed.includes(audience)) {
          await showPanel(token, chatId, origin, settings, '⚠️ Неизвестный режим аудитории.', messageId);
        } else if (audience !== 'standard' && !mtprotoConfigured()) {
          await showPanel(token, chatId, origin, settings, '⚠️ Расширенная аудитория временно недоступна.', messageId);
        } else {
          const next = { ...settings, audience, excluded:['all','contacts'].includes(audience)?settings.excluded:[], picking: '' };
          await saveSettings(token, chatId, origin, next);
          await showPanel(token, chatId, origin, next, homeText(next), messageId);
        }
      } else if (action === 'pick:selected') {
        await beginNativePicker(token, chatId, origin, settings, 'selected');
      } else if (action === 'pick:exclude') {
        await beginNativePicker(token, chatId, origin, settings, 'exclude');
      } else if (action === 'exclude:clear') {
        const next = { ...settings, excluded: [], picking: '' };
        await saveSettings(token, chatId, origin, next);
        await showPanel(token, chatId, origin, next, homeText(next), messageId);
      } else if (action === 'protect:toggle') {
        const next = { ...settings, protect: !settings.protect };
        await saveSettings(token, chatId, origin, next);
        await showPanel(token, chatId, origin, next, homeText(next), messageId);
      } else if (action === 'story:delete') {
        const refreshed = await refreshConnection(token, chatId, origin, settings);
        const current = refreshed.settings;
        const storyId = Number(current.lastStory);
        if (!refreshed.live || !current.bc) {
          await showPanel(token, chatId, origin, current, '🔌 Аккаунт не подключён. Сначала подключи Vetogram.', messageId);
        } else if (!Number.isInteger(storyId) || storyId <= 0) {
          await showPanel(token, chatId, origin, current, '🗑 Нет сохранённой последней Story для удаления.', messageId);
        } else {
          await tg(token, 'deleteStory', { business_connection_id: current.bc, story_id: storyId });
          await markStoryDeleted(chatId, storyId).catch(error => {
            console.warn('Deep Intelligence story delete tracking failed', error?.message || error);
          });
          const next = {
            ...current,
            lastStory: null,
            lastMessage: null,
            processing: false,
            history: markHistoryDeleted(current.history, storyId),
          };
          await saveSettings(token, chatId, origin, next);
          await showPanel(token, chatId, origin, next, '🗑 Последняя Story удалена.', messageId);
        }
      } else if (action === 'view:live-chats') {
        await showPanel(token, chatId, origin, settings, '💬 Мои чаты\\n\\nОткрой Vetogram Mini App → «Мои чаты» → подключи свой Telegram через номер + код либо QR. Business не нужен.', messageId);
      } else if (action === 'view:archive-guide') {
        await showPanel(token, chatId, origin, settings, '↶ Anti-Delete\\n\\nОткрой Telegram → Настройки → Telegram для бизнеса → Чат-боты. Добавь @Vetotg_bot и выбери личные переписки. Затем Vetogram Mini App → Privacy → «Проверить подключение». Архивирует только новые полученные сообщения.', messageId);
      } else if (action === 'view:connect') {
        const refreshed = await refreshConnection(token, chatId, origin, settings);
        await showPanel(token, chatId, origin, refreshed.settings, connectText(refreshed.settings, refreshed.live), messageId);
      } else if (action === 'connect:check') {
        const refreshed = await refreshConnection(token, chatId, origin, settings);
        if (refreshed.live && refreshed.rights) {
          await showPanel(token, chatId, origin, refreshed.settings, connectText(refreshed.settings, true), messageId);
        } else if (refreshed.live) {
          await showPanel(token, chatId, origin, refreshed.settings, connectText(refreshed.settings, true), messageId);
        } else {
          await showPanel(token, chatId, origin, refreshed.settings, '⏳ Vetogram пока не получил активный Business Connection.\n\nЕсли @Vetotg_bot уже выбран в Telegram, как на экране настроек: выключи «Управление историями», включи снова, сохрани и нажми проверить ещё раз. Переподключать весь бот не нужно.', messageId);
        }
      } else if (action === 'view:settings') {
        const refreshed = await refreshConnection(token, chatId, origin, settings);
        await showPanel(token, chatId, origin, refreshed.settings, settingsText(refreshed.settings, refreshed.live), messageId);
      } else if (action === 'view:howto') {
        await showPanel(token, chatId, origin, settings, howToText(settings), messageId);
      }

      res.status(200).json({ ok: true, action });
      return;
    }

    const message = update?.message;
    if (!message) {
      res.status(200).json({ ok: true, ignored: true });
      return;
    }

    const chatId = message.chat.id;
    if(message.chat.type !== 'private' || String(message.from?.id)!==String(chatId)){
      res.status(200).json({ok:true,ignored:true});return;
    }
    let settings = await getStoredSettings(token, chatId);
    const text = String(message.text || '').trim();
    const webAppData = String(message.web_app_data?.data || '');

    const command = text.split(/\s+/)[0].split('@')[0];

    if (webAppData === 'storypilot:picker:selected' || webAppData === 'storypilot:picker:exclude') {
      const refreshed = await refreshConnection(token, chatId, origin, settings);
      if (!refreshed.live || !refreshed.rights) {
        await showFreshPanel(token, chatId, origin, refreshed.settings, connectText(refreshed.settings, refreshed.live));
      } else {
        const kind = webAppData.endsWith(':exclude') ? 'exclude' : 'selected';
        await beginNativePicker(token, chatId, origin, refreshed.settings, kind);
      }
      res.status(200).json({ ok: true, miniapp_picker: true });
      return;
    }

    if (webAppData === 'storypilot:home' || command === '/start' || text === '🚀 Старт') {
      await clearReplyKeyboard(token, chatId);
      const refreshed = await refreshConnection(token, chatId, origin, settings);
      const next = { ...refreshed.settings, picking: '', pickerMessage: null };
      await saveSettings(token, chatId, origin, next);
      await showFreshPanel(token, chatId, origin, next);
      res.status(200).json({ ok: true });
      return;
    }

    if(command==='/public'){
      if(settings.processing&&settings.processingAt&&Date.now()-settings.processingAt<340000){await showPanel(token,chatId,origin,settings,'Дождись завершения предыдущей публикации.');res.status(200).json({ok:false,busy:true});return;}
      const next=publicStorySettings(settings);
      await clearReplyKeyboard(token,chatId);
      await saveSettings(token,chatId,origin,next);
      await showFreshPanel(token,chatId,origin,next,PUBLIC_STORY_MODE_TEXT);
      res.status(200).json({ok:true,audience:'all'});
      return;
    }

    if (command === '/ghost') {
      await sendAppShortcut(
        token,
        chatId,
        origin,
        'privacy',
        '↶ Vetogram Privacy · Anti-Delete\n\nАвтоматическое сохранение: Telegram → Настройки → Telegram для бизнеса → Чат-боты → @Vetotg_bot → выбери личные чаты.\n\nТакже можно вручную сохранить выбранный чат через личный Telegram-аккаунт. Старые удаления не восстановить.',
        '🛡 Открыть Privacy',
      );
      res.status(200).json({ ok: true, screen: 'privacy' });
      return;
    }

    if (command === '/deleted') {
      const url = ghostAppUrl(origin, { screen:'chats', filter:'deleted' });
      await tg(token, 'sendMessage', {
        chat_id: chatId,
        text: '↶ Удалённые сообщения\n\nОткрываю Vetogram Inbox сразу на сохранённых удалениях.',
        reply_markup: { inline_keyboard: [[{ text:'↶ Открыть удалённые', web_app:{ url } }]] },
      });
      res.status(200).json({ ok: true, screen:'chats', filter:'deleted' });
      return;
    }

    if (command === '/edits') {
      const url = ghostAppUrl(origin, { screen:'chats', filter:'edited' });
      await tg(token, 'sendMessage', {
        chat_id: chatId,
        text: '≋ Изменённые сообщения\n\nОткрываю Vetogram Inbox на сообщениях с сохранённой историей правок.',
        reply_markup: { inline_keyboard: [[{ text:'≋ Открыть изменения', web_app:{ url } }]] },
      });
      res.status(200).json({ ok: true, screen:'chats', filter:'edited' });
      return;
    }

    if (command === '/stories') {
      const refreshed = await refreshConnection(token,chatId,origin,settings);
      const session=await getViewerSession(String(chatId)).catch(()=>null);
      const ready=Boolean(session?.status==='active'&&String(session.telegram_account_user_id)===String(chatId)&&session.session_ciphertext);
      await showFreshPanel(token,chatId,origin,{...refreshed.settings,canStories:refreshed.settings.canStories||ready},
        'Истории · отправь фото или MP4 прямо в этот чат.\n\nСначала выбери аудиторию ниже. Исключения применяются без блокировки людей. Настройки Telegram из другого приложения не импортируются. Уведомления зрителей управляются Telegram.');
      res.status(200).json({ok:true,screen:'publish'});return;
    }

    if (command === '/stories_app') {
      await sendAppShortcut(
        token,
        chatId,
        origin,
        'publish',
        '📸 Stories\n\nПубликация, аудитория, исключения и защита контента.',
        '📸 Открыть Stories',
      );
      res.status(200).json({ ok: true, screen: 'publish' });
      return;
    }

    if (command === '/sharepack') {
      const requestedPack = String(text.split(/\s+/).slice(1).join(' ') || '')
        .trim()
        .replace(/^https?:\/\/t\.me\/addemoji\//i, '')
        .replace(/^tg:\/\/addemoji\?set=/i, '')
        .replace(/[^a-zA-Z0-9_]/g, '')
        .slice(0, 64);

      if (!requestedPack) {
        await tg(token, 'sendMessage', {
          chat_id: chatId,
          text: '✦ Проверить / поделиться Emoji Pack\n\nОтправь:\n/sharepack Prostroypz\n\nМожно вставить и полную ссылку t.me/addemoji/…',
        });
        res.status(200).json({ ok: true, sharepack_help: true });
        return;
      }

      try {
        const set = await tg(token, 'getStickerSet', { name: requestedPack });
        const count = Array.isArray(set?.stickers) ? set.stickers.length : 0;
        const title = String(set?.title || requestedPack);
        const link = `https://t.me/addemoji/${requestedPack}`;
        const share = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(title)}`;

        await tg(token, 'sendMessage', {
          chat_id: chatId,
          text: `✦ ${title}\n\nTelegram API видит весь набор: ${count} emoji.\n\nЕсли при нажатии на отдельный emoji показывается один элемент — это карточка конкретного emoji, а не pack. Открывай кнопкой ниже.\n\n${link}`,
          disable_web_page_preview: true,
          reply_markup: {
            inline_keyboard: [
              [{ text: `✦ Открыть весь набор (${count})`, url: link }],
              [{ text: '↗ Поделиться набором', url: share }],
            ],
          },
        });

        res.status(200).json({ ok: true, pack: requestedPack, count });
        return;
      } catch (error) {
        await tg(token, 'sendMessage', {
          chat_id: chatId,
          text: `Не смог открыть набор «${requestedPack}» через Telegram API. Проверь short name после /addemoji/ и попробуй ещё раз.`,
        }).catch(() => {});
        res.status(200).json({ ok: false, pack: requestedPack, error: error?.message || String(error) });
        return;
      }
    }

    if (command === '/studio') {
      await sendAppShortcut(
        token,
        chatId,
        origin,
        'studio',
        '✦ Vetogram Creator Studio\n\nСоздавай custom emoji, sticker packs и бренд-ассеты из prompt или своего логотипа.',
        '✦ Открыть Creator Studio',
      );
      res.status(200).json({ ok: true, screen: 'studio' });
      return;
    }

    if (command === '/viewers') {
      await sendAppShortcut(
        token,
        chatId,
        origin,
        'viewers',
        '👁 Viewer Intelligence\n\nПросмотры, повторные зрители, реакции и история аудитории.',
        '👁 Открыть Intelligence',
      );
      res.status(200).json({ ok: true, screen: 'viewers' });
      return;
    }

    if (command === '/help') {
      await showFreshPanel(token, chatId, origin, settings, howToText(settings));
      res.status(200).json({ ok: true });
      return;
    }

    if (command === '/status') {
      const refreshed = await refreshConnection(token, chatId, origin, settings);
      const next = { ...refreshed.settings, processing: false };
      await saveSettings(token, chatId, origin, next);
      await showFreshPanel(token, chatId, origin, next, settingsText(next, refreshed.live));
      res.status(200).json({ ok: true });
      return;
    }

    if (command === '/delete') {
      const refreshed = await refreshConnection(token, chatId, origin, settings);
      const current = refreshed.settings;
      const storyId = Number(current.lastStory);
      if (!refreshed.live || !current.bc) {
        await showFreshPanel(token, chatId, origin, current, '🔌 Аккаунт не подключён. Сначала подключи Vetogram.');
      } else if (!Number.isInteger(storyId) || storyId <= 0) {
        await showFreshPanel(token, chatId, origin, current, '🗑 Нет сохранённой последней Story для удаления.');
      } else {
        await tg(token, 'deleteStory', { business_connection_id: current.bc, story_id: storyId });
        await markStoryDeleted(chatId, storyId).catch(error => {
          console.warn('Deep Intelligence story delete tracking failed', error?.message || error);
        });
        const next = {
          ...current,
          lastStory: null,
          lastMessage: null,
          processing: false,
          history: markHistoryDeleted(current.history, storyId),
        };
        await saveSettings(token, chatId, origin, next);
        await showFreshPanel(token, chatId, origin, next, '🗑 Последняя Story удалена.');
      }
      res.status(200).json({ ok: true });
      return;
    }

    if (command === '/reset') {
      await removePicker(token, chatId, settings);
      const next = await resetSettings(token, chatId, origin, settings);
      await showFreshPanel(token, chatId, origin, next, '♻️ Настройки аудитории сброшены. Подключение аккаунта сохранено.');
      res.status(200).json({ ok: true });
      return;
    }

    if (text === '✖️ Отмена') {
      await removePicker(token, chatId, settings);
      const next = { ...settings, picking: '', pickerMessage: null };
      await saveSettings(token, chatId, origin, next);
      await showPanel(token, chatId, origin, next);
      res.status(200).json({ ok: true });
      return;
    }

    if (message.users_shared) {
      const usernames = sharedUsernames(message.users_shared);
      const total = message.users_shared.users?.length || 0;
      const missing = total - usernames.length;
      const requestId = Number(message.users_shared.request_id);
      await removePicker(token, chatId, settings);

      if (!usernames.length || missing) {
        const next = { ...settings, pickerMessage: null };
        await saveSettings(token, chatId, origin, next);
        await showPanel(token, chatId, origin, next, 'Telegram не вернул все идентификаторы. Повтори выбор или нажми «Отмена». До этого публикация не выполняется.');
        res.status(200).json({ ok: true, missing_usernames: total });
        return;
      }

      if (requestId === PICK_EXCLUDED) {
        if(missing){await showPanel(token,chatId,origin,settings,'Не удалось получить все выбранные идентификаторы. Повтори выбор. История не будет опубликована до завершения выбора.');res.status(200).json({ok:false});return;}
        const merged = [...new Set([...(settings.excluded || []), ...usernames])].slice(0, MAX_SAVED_USERS);
        const next = { ...settings, audience:['all','contacts'].includes(settings.audience)?settings.audience:'contacts', excluded: merged, picking: '', pickerMessage: null };
        await saveSettings(token, chatId, origin, next);
        await showPanel(token, chatId, origin, next, `${homeText(next)}${missing ? `\n\n⚠️ ${missing} выбранных без @username не добавлены.` : ''}`);
      } else if (requestId === PICK_SELECTED) {
        const merged = [...new Set([...(settings.selected || []), ...usernames])].slice(0, MAX_SAVED_USERS);
        const next = { ...settings, audience: 'selected', excluded:[], selected: merged, picking: '', pickerMessage: null };
        await saveSettings(token, chatId, origin, next);
        await showPanel(token, chatId, origin, next, `${homeText(next)}\n\n➕ Добавлено: ${usernames.length}. Всего выбранных: ${merged.length}. Нажми «🎯 Выбранные» ещё раз, чтобы добавить следующую группу.${missing ? `\n⚠️ ${missing} выбранных без @username не добавлены.` : ''}`);
      } else {
        const next = { ...settings, picking: '', pickerMessage: null };
        await saveSettings(token, chatId, origin, next);
        await showPanel(token, chatId, origin, next, '⚠️ Не удалось определить тип выбора. Попробуй ещё раз.');
      }
      res.status(200).json({ ok: true, usernames });
      return;
    }

    if (settings.picking && text) {
      const usernames = parseUsernames(text);
      if (usernames.length) {
        await removePicker(token, chatId, settings);
        if (settings.picking === 'exclude') {
          const next = { ...settings, audience:['all','contacts'].includes(settings.audience)?settings.audience:'contacts', excluded: [...new Set([...(settings.excluded || []), ...usernames])].slice(0, MAX_SAVED_USERS), picking: '', pickerMessage: null };
          await saveSettings(token, chatId, origin, next);
          await showPanel(token, chatId, origin, next);
        } else {
          const next = { ...settings, audience: 'selected', excluded:[], selected: [...new Set([...(settings.selected || []), ...usernames])].slice(0, MAX_SAVED_USERS), picking: '', pickerMessage: null };
          await saveSettings(token, chatId, origin, next);
          await showPanel(token, chatId, origin, next);
        }
        res.status(200).json({ ok: true });
        return;
      }
    }

    const image = extractImage(message);
    if (image) {
      const current = await getStoredSettings(token, chatId);
      const connectionId = current.bc;
      const sessionRow=await getViewerSession(String(chatId)).catch(()=>null);
      const canUserSession=Boolean(sessionRow?.status==='active'&&String(sessionRow.telegram_account_user_id)===String(chatId)&&sessionRow.session_ciphertext);
      if (!connectionId && !canUserSession) {
        await showPanel(token, chatId, origin, current, '🔌 Сначала подключи аккаунт. Нажми «🔗 Подключить аккаунт» и выполни 4 коротких шага.');
        res.status(200).json({ ok: true, needs_rebind: true });
        return;
      }

      if (current.lastMessage === message.message_id) {
        const duplicateText = current.lastStory
          ? `✅ Эта Story уже опубликована (#${current.lastStory}). Дубликат не создаю.`
          : 'Результат этой отправки ещё не подтверждён. Проверь свои Stories; дубликат не создаю.';
        await showPanel(token, chatId, origin, current, duplicateText);
        res.status(200).json({ ok: true, duplicate: true, story_id: current.lastStory || null });
        return;
      }

      if(current.processing&&current.processingAt&&Date.now()-current.processingAt<340000){await showPanel(token,chatId,origin,current,'Предыдущая публикация ещё обрабатывается. Проверь результат в Telegram.');res.status(200).json({ok:false});return;}
      const connection = connectionId?await tg(token,'getBusinessConnection',{business_connection_id:connectionId}).catch(()=>null):null;
      if (connection && (!message?.from?.id || String(connection?.user?.id)!==String(message.from.id) ||
          String(connection?.id)!==String(connectionId)))
        throw new Error('BUSINESS_STORY_OWNER_OR_CONNECTION_MISMATCH');
      const canBusiness=connection?.is_enabled===true&&connection?.rights?.can_manage_stories===true;
      if(!canUserSession&&!canBusiness)throw Error('Нет разрешения управлять Stories. Подключи аккаунт Telegram.');
      if(current.picking){await showPanel(token,chatId,origin,current,'Заверши выбор людей или нажми «Отмена». История не опубликована.');res.status(200).json({ok:false});return;}
      if(current.audience==='standard'){await showPanel(token,chatId,origin,current,'Сначала выбери «Мои контакты», «Выбранные», «Близкие друзья» или «Все». Стандарт не импортирует сохранённые исключения Telegram.');res.status(200).json({ok:false});return;}

      if (current.audience === 'standard' && current.excluded?.length) {
        await showPanel(token, chatId, origin, current, '⚠️ Исключения не работают в режиме «Стандарт». Выбери «Все», «Мои контакты», «Близкие друзья» или «Выбранные».');
        res.status(200).json({ ok: true });
        return;
      }

      if(String(process.env.VETO_STORAGE_PROVIDER||'').toLowerCase()==='neon'){
        const lease=crypto.randomUUID();if(!await claimStoryLease(chatId,lease)){await showPanel(token,chatId,origin,current,'Другая операция Telegram ещё выполняется. Подожди немного.');res.status(200).json({ok:false,busy:true});return;}storyLease=lease;storyLeaseOwner=chatId;
      }
      const pre = {
        ...current,
        bc: connectionId,
        canStories: true,
        lastMessage: message.message_id,
        lastStory: null,
        processing: true,processingAt:Date.now(),processingNonce:'bot:'+message.message_id,
      };
      await saveSettings(token, chatId, origin, pre);
      console.log('Vetogram publish start', {
        audience: pre.audience,
        selected_count: pre.selected?.length || 0,
        excluded_count: pre.excluded?.length || 0,
        transport: pre.audience === 'standard'||(canBusiness&&ownerPublicStoryMode(chatId)&&image.mediaType==='video') ? 'bot-api' : 'mtproto',
        owner_public_mode:ownerPublicStoryMode(chatId),
      });

      const payload={mediaType:image.mediaType||'photo',caption:image.caption,audience:pre.audience,selected:pre.audience==='selected'?pre.selected:[],excluded:pre.excluded,nonce:'bot:'+chatId+':'+message.message_id,protect:pre.protect};
      const session=canUserSession?(await openJson(sessionRow.session_ciphertext,'session:'+chatId)).session:null;
      const publishBusiness=async()=>{assertBusinessStoryAudience(payload.audience,payload.selected,payload.excluded);return publishPhotoStory({...payload,imageBuffer:await downloadTelegramFile(token,image.fileId),token,businessConnectionId:connectionId,ownerId:String(chatId),verificationSession:session});};
      const directPublicBusiness=canBusiness&&businessStoryAudienceAllowed(payload.audience,payload.selected,payload.excluded);
      const story=directPublicBusiness
        ? await publishBusiness()
        : canUserSession
        ? await publishWithBusinessFallback({
          businessVerified:canBusiness,audience:payload.audience,selected:payload.selected,excluded:payload.excluded,
          publishPersonal:async()=>publishPhotoStoryUserSession({...payload,loadImageBuffer:()=>downloadTelegramFile(token,image.fileId),session,ownerId:String(chatId)}),
          publishBusiness,
        })
        : await publishBusiness();

      console.log('Vetogram publish success', {
        audience: pre.audience,
        transport: story.transport,
      });

      const skippedExcluded = story.skippedExcluded || [];
      const skippedSelected = story.skippedSelected || [];
      const next = {
        ...pre,
        processing: false,
        lastStory: String(story.id),
        excluded: (pre.excluded || []).filter(u => !skippedExcluded.includes(u)),
        selected: (pre.selected || []).filter(u => !skippedSelected.includes(u)),
      };
      next.history = appendHistory(next, story);
      await saveSettings(token, chatId, origin, next).catch(()=>console.warn('[story-publish] confirmed_menu_save_failed'));

      const postedAt = new Date();
      const watchHours = Math.max(48, Number(process.env.VIEWER_WATCH_HOURS || 72));
      await trackPublishedStory({
        telegram_user_id: String(chatId),
        story_id: Number(story.id),
        posted_at: postedAt.toISOString(),
        expires_at: new Date(postedAt.getTime() + STORY_PERIOD_SECONDS * 1000).toISOString(),
        watch_until: new Date(postedAt.getTime() + watchHours * 60 * 60 * 1000).toISOString(),
        audience: next.audience || 'standard',
        protected: Boolean(next.protect),
        active: true,
        last_error: null,
      }).catch(error => {
        console.warn('Deep Intelligence story tracking skipped', error?.message || error);
      });
      const cleaned = [...skippedExcluded, ...skippedSelected];
      await showPanel(token, chatId, origin, next, `✅ Story опубликована\n\n👁 ${audienceLabel(next.audience, next.selected)}${next.excluded?.length ? `\n🚫 Кроме: ${next.excluded.map(u => `@${u}`).join(', ')}` : ''}${next.protect ? '\n🛡 Защита включена' : ''}${cleaned.length ? `\n\n🧹 Удалил из приватности неактуальные usernames: ${cleaned.map(u => `@${u}`).join(', ')}` : ''}\n\n${next.audience==='all'&&!next.excluded?.length?'🌍 История публична. Измени аудиторию в Telegram.\n\n':''}📸 Отправь следующее фото или видео — настройки сохранятся.`).catch(()=>{});
      res.status(200).json({ ok: true, story_id: story.id, transport: story.transport,publicStory:next.audience==='all'&&!next.excluded?.length });
      return;
    }

    if (message.document?.file_id && String(message.document.mime_type || '').startsWith('image/')) {
      await showPanel(token, chatId, origin, settings, '⚠️ Поддерживаются JPG, PNG и WEBP. Отправь изображение в одном из этих форматов.');
      res.status(200).json({ ok: true, unsupported_image: true });
      return;
    }

    await showPanel(token, chatId, origin, settings);
    res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Webhook error', error?.telegram || error);
    const chatId = update?.callback_query?.message?.chat?.id || update?.message?.chat?.id || update?.business_connection?.user_chat_id;
    if (update?.message && extractImage(update.message)) {
      console.error('Vetogram publish failed', {
        chat_id: chatId || null,
        message_id: update.message.message_id || null,
        error: error?.telegram?.description || error?.message || String(error),
      });
    }
    const description = error?.errorMessage || error?.telegram?.description || error?.message || String(error);
    const failureCode=typeof storyFailureCode==='function'?storyFailureCode(error):null;
    if (chatId) {
      let settings = await getStoredSettings(token, chatId).catch(() => defaultSettings());
      if (update?.message?.message_id && settings.lastMessage === update.message.message_id) {
        settings = { ...settings, lastMessage: /STORY_PUBLISH_RESULT_UNCERTAIN|DELETE_UNCONFIRMED|network|timeout|ECONNRESET|ETIMEDOUT/i.test(description)?settings.lastMessage:null, lastStory: null, processing: false };
        await saveSettings(token, chatId, origin, settings).catch(() => {});
      }
      try {
        await showPanel(token, chatId, origin, settings, `❌ Не получилось опубликовать\n\n${friendlyPublishError(description)}\n\nПроверь настройки и отправь фото или видео ещё раз.`);
      } catch {
        await showFreshPanel(token, chatId, origin, { ...settings, panel: null }, `❌ Не получилось опубликовать\n\n${friendlyPublishError(description)}\n\nПроверь настройки и отправь фото или видео ещё раз.`).catch(() => {});
      }
    }
    res.status(200).json({ ok: false, error: description,code:failureCode,reason:friendlyPublishError(failureCode||description) });
  } finally{if(storyLease&&typeof releaseStoryLease==='function')await releaseStoryLease(storyLeaseOwner,storyLease).catch(()=>{});}
}


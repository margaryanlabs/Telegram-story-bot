import {waitUntil} from '@vercel/functions';
import {createPairGrant} from '../lib/vetogram-private-auth.js';
import crypto from 'node:crypto';
import v7Handler from './webhook-v7.js';

function telegramUrl(token, method) {
  return `https://api.telegram.org/bot${token}/${method}`;
}

async function tg(token, method, body = {}) {
  if (!token) return null;
  try {
    const response = await fetch(telegramUrl(token, method), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal:AbortSignal.timeout(10000),
    });
    const data = await response.json().catch(() => null);
    return data?.ok ? data.result : null;
  } catch {
    return null;
  }
}

async function deleteMessage(token, chatId, messageId) {
  if (!chatId || !messageId) return;
  await tg(token, 'deleteMessage', { chat_id: chatId, message_id: messageId });
}

async function editMessage(token, chatId, messageId, text) {
  if (!chatId || !messageId) return;
  await tg(token, 'editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text,
    disable_web_page_preview: true,
  });
}

function parseStoredState(menu) {
  if (menu?.type !== 'web_app' || !menu?.web_app?.url) return {};
  try {
    const url = new URL(menu.web_app.url);
    return {
      pickerMessage: Number(url.searchParams.get('pm') || 0) || null,
      audience: url.searchParams.get('aud') || 'standard',
      selectedCount: (url.searchParams.get('sel') || '').split(',').filter(Boolean).length,
      excludedCount: (url.searchParams.get('exc') || '').split(',').filter(Boolean).length,
      lastStory: url.searchParams.get('ls') || null,
      lastMessage: Number(url.searchParams.get('lm') || 0) || null,
      processing: url.searchParams.get('pr') === '1',
      protect: url.searchParams.get('prot') === '1',
    };
  } catch {
    return {};
  }
}

async function getStoredState(token, chatId) {
  if (!chatId) return {};
  const menu = await tg(token, 'getChatMenuButton', { chat_id: chatId });
  return parseStoredState(menu);
}

function isSupportedImageMessage(message) {
  if (message?.photo?.length || message?.video?.file_id || (message?.document?.file_id && /^video\//i.test(message.document.mime_type||''))) return true;
  const mime = String(message?.document?.mime_type || '').toLowerCase();
  return Boolean(message?.document?.file_id && ['image/jpeg', 'image/png', 'image/webp'].includes(mime));
}

function audienceLabel(state = {}) {
  if (state.audience === 'all') return '🌍 Все';
  if (state.audience === 'contacts') return '👥 Мои контакты';
  if (state.audience === 'close') return '⭐ Близкие друзья';
  if (state.audience === 'selected') return `🎯 Выбранные${state.selectedCount ? ` (${state.selectedCount})` : ''}`;
  return '⚡ Стандарт Telegram';
}

// The v8 wrapper adds optional UI around the v7 source of truth.
// A Telegram transport error while showing a progress message or cleaning
 // up a picker must never suppress the real webhook processing.
async function bestEffortUi(label, operation) {
  try { return await operation(); }
  catch (error) {
    console.warn('Vetogram optional webhook UI failed',label,error?.message||String(error));
    return null;
  }
}

export default async function handler(req, res) {
  const token = process.env.TELEGRAM_BOT_TOKEN;

  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.status(200).json({ ok: true, service: 'telegram-story-bot-v8' });
    return;
  }

  // v8 must never create Telegram-side effects before the webhook authenticity check.
  if (req.method === 'POST' && token) {
    const expectedSecret = crypto.createHash('sha256').update(token).digest('hex').slice(0, 32);
    if (req.headers['x-telegram-bot-api-secret-token'] !== expectedSecret) {
      return v7Handler(req, res);
    }
  }

  let update = req.body;
  if (typeof update === 'string') {
    try { update = JSON.parse(update); } catch { update = null; }
  }

  const message = req.method === 'POST' ? update?.message : null;
  const chatId = message?.chat?.id || update?.callback_query?.message?.chat?.id || null;
  const text = String(message?.text || '').trim();
  const ownPrivateChat=message?.chat?.type==='private'&&String(message?.from?.id)===String(chatId);
  const pairing = text.match(/^\/start(?:@Vetotg_bot)? pwa_([A-Za-z0-9_-]{43})$/i);
  if (token && ownPrivateChat && pairing) {
    const code=createPairGrant(pairing[1],message.from,token);
    if(!code)return res.status(400).json({ok:false});
    try {
      await tg(token,'sendMessage',{chat_id:chatId,disable_notification:true,parse_mode:'HTML',
        text:'VETOGRAM Private · вход на 7 дней.\nСкопируй код только в окно входа, которое ты сам открыл. Никому не пересылай код.\n\n<code>'+code+'</code>'});
      return res.status(200).json({ok:true,privatePairing:true});
    } catch { return res.status(503).json({ok:false,error:'Pairing temporarily unavailable'}); }
  }
  const pickerResult = ownPrivateChat && Boolean(message?.users_shared);
  const pickerCancel = ownPrivateChat && (text === '✖️ Отмена' || text === '✖️ Отмена выбора');
  const imageMessage = ownPrivateChat && isSupportedImageMessage(message);

  async function processUpdate(){
  const before=(pickerResult||pickerCancel||imageMessage)&&chatId?(await bestEffortUi('prior_picker_state',()=>getStoredState(token,chatId)))||{}:{};
  let progressMessage=null;
  if(imageMessage&&chatId){
    progressMessage=await bestEffortUi('story_progress',()=>tg(token,'sendMessage',{chat_id:chatId,text:'Публикация · проверяю аудиторию и медиа…',disable_notification:true}));
  }
  // Capture v7's final response. Do not finish the runtime before its Telegram
  // result message and cleanup have been sent.
  let resultPayload=null,statusCode=200;
  const delegated={status(code){statusCode=code;return this;},json(payload){resultPayload=payload;return this;},setHeader(){}};
  await v7Handler(req,delegated);

  // Native picker is useful, but its helper messages should disappear after the choice.
  if ((pickerResult || pickerCancel) && chatId) {
    await bestEffortUi('picker_cleanup',()=>deleteMessage(token, chatId, before.pickerMessage));
    await bestEffortUi('picker_selection_cleanup',()=>deleteMessage(token, chatId, message?.message_id));
  }

  // The main panel can sit far above the newly sent photo. Keep immediate feedback near the photo.
  if (imageMessage && chatId && progressMessage?.message_id) {
    const after = (await bestEffortUi('updated_story_state',()=>getStoredState(token, chatId))) || {};
    const success = Boolean(resultPayload?.ok && resultPayload?.story_id);

    if (success) {
      const parts = [
        '✅ Story опубликована',
        `👁 ${resultPayload.publicStory===true?'🌍 Все · публично':audienceLabel(after)}`,
      ];
      if (resultPayload.publicStory!==true&&after.excludedCount) parts.push(`🚫 Исключений: ${after.excludedCount}`);
      if (after.protect) parts.push('🛡 Защита включена');
      if(resultPayload.publicStory===true){
        parts.push('История публична. Открой её в Telegram и измени аудиторию.');
        const username=String(message?.from?.username||'');
        if(/^[A-Za-z0-9_]{1,64}$/.test(username)&&Number.isInteger(Number(resultPayload.story_id))&&Number(resultPayload.story_id)>0)parts.push('https://t.me/'+username+'/s/'+Number(resultPayload.story_id));
      }
      await bestEffortUi('story_published_notice',()=>editMessage(token, chatId, progressMessage.message_id, parts.join('\n')));
    } else if (resultPayload?.duplicate) {
      await bestEffortUi('story_duplicate_notice',()=>editMessage(token, chatId, progressMessage.message_id, 'Повторная отправка не выполнена. Проверь свои Stories в Telegram.'));
    } else {
      await bestEffortUi('story_failed_notice',()=>editMessage(token, chatId, progressMessage.message_id, resultPayload?.busy?'Другая публикация ещё выполняется.':resultPayload?.reason?('Публикация не выполнена.\n'+resultPayload.reason):resultPayload?.error?'Не удалось подтвердить публикацию. Проверь сообщение с причиной.':'История не опубликована. Проверь аудиторию и подключение.'));
    }
  }
  return {statusCode,payload:resultPayload||{ok:false}};
  }
  if(imageMessage&&typeof waitUntil==='function'&&process.env.VERCEL==='1'){
    // Telegram receives an acknowledgement immediately; Vercel keeps the
    // original invocation alive for video preprocessing and the final notice.
    const task=processUpdate().catch(()=>console.warn('[story-publish] background_failed'));
    waitUntil(task);
    return res.status(200).json({ok:true,accepted:true});
  }
  const result=await processUpdate();
  return res.status(result.statusCode).json(result.payload);
}

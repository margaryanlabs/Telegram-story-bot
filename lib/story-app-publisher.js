import crypto from 'node:crypto';
import sharp from 'sharp';
import {prepareStoryVideo} from './story-video.js';
import {buildPortalStoryArea} from './story-portal-media-area.js';
import {confirmedBotStoryId} from './vetogram-story-publish-result.js';
import {verifyTelegramClientOwner} from './telegram-owner-runtime.js';

export const STORY_PERIOD_SECONDS = 86400;
const MAX_STORY_BYTES = 10 * 1024 * 1024;
const MAX_SAVED_USERS = 100;

function telegramUrl(token, method) {
  return `https://api.telegram.org/bot${token}/${method}`;
}

function normalizeUsername(value) {
  return String(value || '').trim().replace(/^@/, '').replace(/[^a-zA-Z0-9_]/g, '');
}

function mtprotoConfigured() {
  return Boolean(process.env.TELEGRAM_API_ID && process.env.TELEGRAM_API_HASH);
}

async function preparePhoto(buffer) {
  const rotated = await sharp(buffer).rotate().toBuffer();
  const background = await sharp(rotated)
    .resize(1080, 1920, { fit: 'cover', position: 'centre' })
    .blur(28)
    .modulate({ brightness: 0.72, saturation: 0.9 })
    .jpeg({ quality: 82 })
    .toBuffer();

  const foreground = await sharp(rotated)
    .resize(1080, 1920, { fit: 'inside', withoutEnlargement: false })
    .jpeg({ quality: 94, mozjpeg: true })
    .toBuffer();
  const meta = await sharp(foreground).metadata();
  const width = meta.width || 1080;
  const height = meta.height || 1920;

  const out = await sharp(background)
    .composite([{
      input: foreground,
      left: Math.max(0, Math.floor((1080 - width) / 2)),
      top: Math.max(0, Math.floor((1920 - height) / 2)),
    }])
    .jpeg({ quality: 92, mozjpeg: true })
    .toBuffer();

  if (out.length > MAX_STORY_BYTES) throw new Error('Готовое фото превышает лимит Telegram 10 MB');
  return out;
}

async function postPhotoStoryBotApi(token, businessConnectionId, imageBuffer, caption = '', protect = false, portalLink = null, mediaType = 'photo', videoEdit, expectedOwner) {
  if(mediaType==='video')console.info('[story-video] encoding');
  const video = mediaType === 'video' ? await prepareStoryVideo(imageBuffer,videoEdit).catch(error=>{
    console.warn('[story-video] encoding_failed');
    throw error;
  }) : null;
  if(video)console.info('[story-video] encoded');
  const prepared = video ? video.buffer : await preparePhoto(imageBuffer);
  const form = new FormData();
  form.set('business_connection_id', businessConnectionId);
  form.set('content', JSON.stringify(video ? {type:'video',video:'attach://story',duration:video.duration} : {type:'photo',photo:'attach://story'}));
  form.set('active_period', String(STORY_PERIOD_SECONDS));
  if (caption) form.set('caption', caption.slice(0, 2048));
  if (protect) form.set('protect_content', 'true');
  if (portalLink) form.set('areas', JSON.stringify(buildPortalStoryArea(portalLink)));
  form.set('story', new Blob([prepared], { type: video ? 'video/mp4' : 'image/jpeg' }), video ? 'story.mp4' : 'story.jpg');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90000);
  let response;
  try {
    response = await fetch(telegramUrl(token, 'postStory'), {
      method: 'POST',
      body: form,
      signal: controller.signal,
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('Telegram слишком долго отвечает. Попробуй ещё раз.');
    throw error;
  } finally {
    clearTimeout(timeout);
  }

  let data;
  try { data = await response.json(); } catch { data = null; }
  if (!response.ok || !data?.ok) {
    const err = new Error(data?.description || `postStory failed: ${response.status}`);
    err.telegram = data;
    throw err;
  }
  if(expectedOwner!=null&&String(data.result?.chat?.id)!==String(expectedOwner))throw Error('STORY_PUBLISH_RESULT_UNCERTAIN');
  return { id: confirmedBotStoryId(data), transport: 'bot-api' };
}

async function resolveUsers(client, Api, usernames) {
  const users = [];
  const skipped = [];
  const unique = [...new Set((usernames || []).map(normalizeUsername).filter(Boolean))].slice(0, MAX_SAVED_USERS);
  const batchSize = 5;

  for (let offset = 0; offset < unique.length; offset += batchSize) {
    const batch = unique.slice(offset, offset + batchSize);
    const results = await Promise.all(batch.map(async (username) => {
      try {
        const picked = username.match(/^id_(\d{1,20})(?:_(.+))?$/);
        let user;
        if(picked){
          // A renamed username must never resolve to a different excluded person.
          if(picked[2]){
            const resolved=await client.invoke(new Api.contacts.ResolveUsername({username:picked[2]})).catch(()=>null);
            user=resolved?.users?.find(item=>String(item.id)===picked[1] && item.accessHash!=null);
          }
          if(!user){
            const contacts=await client.invoke(new Api.contacts.GetContacts({hash:0n})).catch(()=>null);
            user=contacts?.users?.find(item=>String(item.id)===picked[1] && item.accessHash!=null);
          }
          if(!user) return {username,skipped:true};
        }else{
          const resolved=await client.invoke(new Api.contacts.ResolveUsername({username}));
          user=resolved?.users?.find(item=>item?.accessHash!=null);
        }
        if(!user?.id || user.accessHash==null) return {username,skipped:true};
        return {username,input:new Api.InputUser({userId:user.id,accessHash:user.accessHash})};
      } catch (error) {
        const description = error?.errorMessage || error?.message || String(error);
        if (/USERNAME_NOT_OCCUPIED|USERNAME_INVALID|Не удалось найти/i.test(description)) {
          return { username, skipped: true };
        }
        throw error;
      }
    }));

    for (const result of results) {
      if (result.skipped) skipped.push(result.username);
      else users.push(result.input);
    }
  }

  return { users, skipped };
}

export async function buildPrivacyRules(client, Api, audience, selected, excluded) {
  const rules = [];
  if(excluded?.length && !['all','contacts'].includes(audience)) throw Error('Выбранный режим не поддерживает исключения. История не опубликована.');
  let skippedExcluded = [];
  let skippedSelected = [];

  if (audience === 'all') {
    rules.push(new Api.InputPrivacyValueAllowAll({}));
    if (excluded?.length) {
      const resolved = await resolveUsers(client, Api, excluded);
      if(resolved.skipped.length || resolved.users.length !== new Set(excluded.map(normalizeUsername).filter(Boolean)).size) throw Error('Не удалось подтвердить всех исключённых людей. История не опубликована.');
      skippedExcluded = [];
      if (resolved.users.length) {
        rules.unshift(new Api.InputPrivacyValueDisallowUsers({ users: resolved.users }));
      }
    }
  } else if (audience === 'contacts') {
    rules.push(new Api.InputPrivacyValueAllowContacts({}));
    if (excluded?.length) {
      const resolved = await resolveUsers(client, Api, excluded);
      if(resolved.skipped.length || resolved.users.length !== new Set(excluded.map(normalizeUsername).filter(Boolean)).size) throw Error('Не удалось подтвердить всех исключённых людей. История не опубликована.');
      skippedExcluded = [];
      if (resolved.users.length) {
        rules.unshift(new Api.InputPrivacyValueDisallowUsers({ users: resolved.users }));
      }
    }
  } else if (audience === 'close') {
    rules.push(new Api.InputPrivacyValueAllowCloseFriends({}));
  } else if (audience === 'selected') {
    if (!selected?.length) throw new Error('Список выбранных людей пуст');
    const resolved = await resolveUsers(client, Api, selected);
    if(resolved.skipped.length) throw Error('Не удалось подтвердить всех выбранных людей. История не опубликована.');
    skippedSelected = [];
    if (!resolved.users.length) {
      throw new Error('Список выбранных людей больше не актуален. Добавь людей заново.');
    }
    rules.push(new Api.InputPrivacyValueAllowUsers({ users: resolved.users }));
  } else {
    throw new Error(`Неизвестный режим аудитории: ${audience}`);
  }

  return { rules, skippedExcluded, skippedSelected };
}

function privacyClassNames(story) {
  return (story?.privacy || []).map(rule => String(rule?.className || rule?.constructor?.name || '')).filter(Boolean);
}

export function storyMatchesAudience(story, audience) {
  const privacy = privacyClassNames(story);
  if (audience === 'all') {
    return Boolean(story?.public) || privacy.some(name => /PrivacyValueAllowAll/i.test(name));
  }
  if (audience === 'contacts') {
    return Boolean(story?.contacts) || privacy.some(name => /PrivacyValueAllowContacts/i.test(name));
  }
  if (audience === 'close') {
    return Boolean(story?.closeFriends) || privacy.some(name => /PrivacyValueAllowCloseFriends/i.test(name));
  }
  if (audience === 'selected') {
    return Boolean(story?.selectedContacts) || privacy.some(name => /PrivacyValueAllowUsers/i.test(name));
  }
  return true;
}

export function storyMatchesExactPrivacy(story,audience,expected){
  if(!storyMatchesAudience(story,audience) || (audience!=='all'&&story?.public===true))return false;
  const canon=rule=>({
    kind:String(rule?.className||rule?.constructor?.name||'').replace(/^Input/,''),
    users:(rule?.users||[]).map(u=>String(u?.userId??u)).sort()
  });
  // Telegram privacy rules are ordered; a broader allow before an exclusion is unsafe.
  const actual=(story?.privacy||[]).map(canon), desired=(expected||[]).map(canon);
  return JSON.stringify(actual)===JSON.stringify(desired);
}
async function verifyStoryPrivacy(client, peer, storyId, audience, expectedRules) {
  if (audience === 'standard') return { verified: true, audience };
  try {
    const result = await client.api.stories.getStoriesByID({
      peer,
      id: [Number(storyId)],
    });
    const story = result?.stories?.find(item => Number(item?.id) === Number(storyId)) || null;
    if (!story) return { verified: false, audience, reason: 'story_not_returned' };
    return {
      verified: storyMatchesExactPrivacy(story, audience, expectedRules),
      audience,
      flags: {
        public: Boolean(story.public),
        contacts: Boolean(story.contacts),
        closeFriends: Boolean(story.closeFriends),
        selectedContacts: Boolean(story.selectedContacts),
      },
      privacy: privacyClassNames(story),
    };
  } catch (error) {
    return {
      verified: false,
      audience,
      reason: error?.errorMessage || error?.message || String(error),
    };
  }
}

function deterministicRandomId(connectionId, nonce) {
  const digest = crypto.createHash('sha256')
    .update(`${connectionId}:${nonce}`)
    .digest();
  return digest.readBigInt64BE(0);
}

async function uploadStoryMedia(client,Api,CustomFile,imageBuffer,mediaType,videoEdit){
  const video=mediaType==='video'?await prepareStoryVideo(imageBuffer,videoEdit):null;
  const prepared=video?video.buffer:await preparePhoto(imageBuffer);
  const file=await client.uploadFile({file:new CustomFile(video?'story.mp4':'story.jpg',prepared.length,'',prepared),workers:2,maxBufferSize:prepared.length});
  return video?new Api.InputMediaUploadedDocument({file,mimeType:'video/mp4',attributes:[
    new Api.DocumentAttributeVideo({duration:video.duration,w:video.width,h:video.height,supportsStreaming:true}),
    new Api.DocumentAttributeFilename({fileName:'story.mp4'})
  ]}):new Api.InputMediaUploadedPhoto({file});
}
async function postPhotoStoryMtproto(token, connectionId, imageBuffer, caption, audience, selected, excluded, nonce, protect = false, mediaType = 'photo', videoEdit, ownerId, verificationSession) {
  if (!mtprotoConfigured()) throw new Error('Расширенная приватность не настроена');

  const apiId = Number(process.env.TELEGRAM_API_ID);
  const apiHash = String(process.env.TELEGRAM_API_HASH || '');
  const [{ TelegramClient, Api }, { StringSession }, { CustomFile }] = await Promise.all([
    import('teleproto'),
    import('teleproto/sessions/index.js'),
    import('teleproto/client/uploads.js'),
  ]);

  const client = new TelegramClient(new StringSession(''), apiId, apiHash, {
    connectionRetries: 3,
    useWSS: false,
  });

  try {
    await client.start({
      botAuthToken: token,
      onError: error => console.error('Story Pilot app publish MTProto auth error', error),
    });

    const updates = await client.invoke(new Api.account.GetBotBusinessConnection({ connectionId }));
    const update = updates?.updates?.find(item => item?.connection?.connectionId === connectionId);
    const userId = update?.connection?.userId;
    if (!userId) throw new Error('Не удалось определить подключённый аккаунт');
    if(ownerId!=null&&String(userId)!==String(ownerId))throw Error('BUSINESS_STORY_OWNER_OR_CONNECTION_MISMATCH');
    if(update.connection.disabled===true||update.connection.rights?.manageStories!==true)throw Error('Нет права can_manage_stories');

    const businessUser = updates?.users?.find(item => String(item?.id) === String(userId));
    const peer = new Api.InputPeerUser({
      userId,
      accessHash: businessUser?.accessHash ?? BigInt(0),
    });

    const privacy = await buildPrivacyRules(client, Api, audience, selected, excluded);
    const media=await uploadStoryMedia(client,Api,CustomFile,imageBuffer,mediaType,videoEdit);

    const randomId = deterministicRandomId(connectionId, nonce);

    const result = await client.invoke(new Api.stories.SendStory({
      peer,
      media,
      caption: caption ? caption.slice(0, 2048) : undefined,
      privacyRules: privacy.rules,
      randomId,
      period: STORY_PERIOD_SECONDS,
      noforwards: Boolean(protect),
    }));

    const idUpdate = result?.updates?.find(item =>
      item?.className === 'UpdateStoryID' && item?.randomId?.toString?.() === randomId.toString()
    );
    // The random ID is the precise receipt; never guess another Story ID.
    let storyId = idUpdate?.id ?? null;

    // An absent storyId is NOT evidence that the owner's latest Story is ours.
    // Guessing the newest ID risks confirming or deleting an unrelated Story.
    if (!storyId) throw new Error('STORY_PUBLISH_RESULT_UNCERTAIN: Проверь свои Stories в Telegram. Не публикуй повторно, пока не убедишься в результате.');

    if (!Number.isInteger(Number(storyId)) || Number(storyId) <= 0) {
      throw new Error('Telegram опубликовал Story, но не вернул её ID. Повтори действие через несколько секунд.');
    }

    // getStoriesByID is a user-only method. A genuine server UpdateStory
    // for this exact ID can itself prove privacy; otherwise read via the
    // verified owner session (which need not have posting permission).
    const confirmedUpdate=result?.updates?.find(item=>String(item?.peer?.userId)===String(userId)&&Number(item?.story?.id)===Number(storyId));
    const privacyVerification=verificationSession&&ownerId
      ? await verifyBusinessStoryAsOwner(verificationSession,ownerId,Number(storyId),audience,privacy.rules)
      : {verified:!!confirmedUpdate&&storyMatchesExactPrivacy(confirmedUpdate.story,audience,privacy.rules),audience};

    if (!privacyVerification.verified) {
      // Use the official Business Bot API for rollback, not the user-only
      // raw deleteStories RPC. If deletion cannot be confirmed, say so.
      await deleteBusinessStory(token,connectionId,Number(storyId)).catch(() => {throw Error('STORY_PRIVACY_DELETE_UNCONFIRMED: Проверь и удали историю в Telegram.');});
      const error = new Error(`STORY_PRIVACY_MISMATCH:${audience}`);
      error.privacyVerification = privacyVerification;
      throw error;
    }

    return {
      id: Number(storyId),
      transport: 'mtproto',
      skippedExcluded: privacy.skippedExcluded,
      skippedSelected: privacy.skippedSelected,
      privacyVerified: true,
      verifiedAudience: audience,
    };
  } finally {
    await client.disconnect().catch(() => {});
  }
}

async function verifyBusinessStoryAsOwner(session,ownerId,storyId,audience,expectedRules){
  const [{TelegramClient},{StringSession}]=await Promise.all([import('teleproto'),import('teleproto/sessions/index.js')]);
  const owner=new TelegramClient(new StringSession(String(session)),Number(process.env.TELEGRAM_API_ID),String(process.env.TELEGRAM_API_HASH),{connectionRetries:1,useWSS:false});
  try{
    await owner.connect();
    await verifyTelegramClientOwner(owner,String(ownerId));
    return await verifyStoryPrivacy(owner,await owner.getInputEntity('me'),storyId,audience,expectedRules);
  }catch{return {verified:false,audience,reason:'owner_privacy_verification_failed'};}
  finally{await owner.disconnect().catch(()=>{});}
}

async function deleteBusinessStory(token,connectionId,storyId){
  const response=await fetch(telegramUrl(token,'deleteStory'),{
    method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({business_connection_id:connectionId,story_id:storyId}),
    signal:AbortSignal.timeout(15000),
  });
  const data=await response.json();
  if(!response.ok||data?.ok!==true||data.result!==true)throw Error('STORY_PRIVACY_DELETE_UNCONFIRMED');
}

function isTransientMtprotoError(error) {
  const description = String(error?.errorMessage || error?.message || error || '');
  return /ETIMEDOUT|ECONNRESET|EAI_AGAIN|socket hang up|connection closed|timed out|network error/i.test(description)
    && !/FLOOD_WAIT|STORY_SEND_FLOOD/i.test(description);
}

async function postPhotoStoryMtprotoWithRetry(...args) {
  try {
    return await postPhotoStoryMtproto(...args);
  } catch (error) {
    if (!isTransientMtprotoError(error)) throw error;
    return postPhotoStoryMtproto(...args);
  }
}

// Production evidence: Telegram accepted AllowContacts on the connected bot
// route but created a PUBLIC story (PrivacyValueAllowAll). Do not upload any
// private/exclusion audience through this route, even on direct business calls.
// Explicit owner opt-in is configured server-side, never by an untrusted
// client ID or a global default. Other connected accounts keep their privacy.
export function ownerPublicStoryMode(ownerId,configured=process.env.VETOGRAM_PUBLIC_STORY_OWNER_IDS){
  const id=String(ownerId??'');
  return /^\d{1,20}$/.test(id)&&String(configured??'').split(/[\s,;]+/).includes(id);
}
export function applyOwnerPublicStoryMode(settings,ownerId,configured){
  if(!ownerPublicStoryMode(ownerId,configured))return settings;
  return {...settings,audience:'all',selected:[],excluded:[],picking:'',pickerMessage:null,ownerPublicStoryMode:true};
}

export function businessStoryAudienceAllowed(audience,selected=[],excluded=[]){
  return audience==='all'&&Array.isArray(selected)&&selected.length===0&&Array.isArray(excluded)&&excluded.length===0;
}
export function assertBusinessStoryAudience(audience,selected=[],excluded=[]){
  if(!businessStoryAudienceAllowed(audience,selected,excluded))throw Error('STORY_BUSINESS_PUBLIC_ONLY');
}

export async function publishPhotoStory({
  token,
  businessConnectionId,
  ownerId,
  verificationSession,
  imageBuffer,
  caption = '',
  audience = 'standard',
  selected = [],
  excluded = [],
  nonce,
  protect = false,
  portalLink = null,
  mediaType = 'photo',
  videoEdit,
}) {
  if (portalLink && mediaType==='video') throw Error('Portal не поддерживается для видео');
  if (audience==='standard' && excluded?.length) throw Error('Исключения требуют явного режима аудитории.');
  if (portalLink && audience !== 'standard') throw Error('STORY_PORTAL_REQUIRES_STANDARD_BUSINESS');
  if (audience === 'standard') {
    return postPhotoStoryBotApi(token, businessConnectionId, imageBuffer, caption, protect, portalLink, mediaType, videoEdit);
  }
  assertBusinessStoryAudience(audience,selected,excluded);

  // Both callers already check the live connection. Revalidate here so the
  // public video path cannot be called independently for another owner.
  if(mediaType==='video'&&ownerPublicStoryMode(ownerId)){
    const check=await fetch(telegramUrl(token,'getBusinessConnection'),{
      method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({business_connection_id:businessConnectionId}),signal:AbortSignal.timeout(12000)
    });
    const data=await check.json(),connection=data?.result;
    if(!check.ok||!data.ok||!businessConnectionId||connection?.id!==businessConnectionId||
       String(connection?.user?.id)!==String(ownerId)||connection?.is_enabled!==true||
       connection?.rights?.can_manage_stories!==true)throw Error('BUSINESS_CONNECTION_INVALID');
    // postStory has no random_id. Never retry an ambiguous upload.
    let receipt;
    try {
      receipt=await postPhotoStoryBotApi(token,businessConnectionId,imageBuffer,caption,protect,null,mediaType,videoEdit,ownerId);
    }catch(error){
      const status=Number(error?.telegram?.error_code)||0;
      console.warn('[story-video] post_failed',JSON.stringify({status,code:storyFailureCode(error)||'OTHER'}));
      if(status>=500||/fetch failed|слишком долго|postStory failed|ECONNRESET|ETIMEDOUT/i.test(error.message))throw Error('STORY_PUBLISH_RESULT_UNCERTAIN');
      throw error;
    }
    console.info('[story-video] public_post_confirmed');
    return {id:receipt.id,transport:receipt.transport};
  }

  return postPhotoStoryMtprotoWithRetry(
    token,
    businessConnectionId,
    imageBuffer,
    caption,
    audience,
    selected,
    excluded,
    nonce,
    protect,
    mediaType,
    videoEdit,
    ownerId,
    verificationSession,
  );
}


// Telegram decides whether this account/client is allowed to post. Check
// before decoding, transcoding or uploading media; never bypass the result.
export async function assertStorySlot(client,Api,peer){
  let result;
  try { result=await client.invoke(new Api.stories.CanSendStory({peer})); }
  catch(error) {
    // This marker can only be set before media is loaded or uploaded.
    if(storyFailureCode(error)==='PREMIUM_ACCOUNT_REQUIRED') error.storyPermissionRejectedBeforeUpload=true;
    throw error;
  }
  if(Number.isFinite(Number(result?.countRemains))&&Number(result.countRemains)<=0)throw Error('STORIES_TOO_MUCH');
  return result;
}
export async function preflightUserStory({session,ownerId}){
  if(!mtprotoConfigured()||!session)throw Error('Telegram account is not connected');
  const [{TelegramClient,Api},{StringSession}]=await Promise.all([import('teleproto'),import('teleproto/sessions/index.js')]);
  const client=new TelegramClient(new StringSession(String(session)),Number(process.env.TELEGRAM_API_ID),String(process.env.TELEGRAM_API_HASH),{connectionRetries:1,useWSS:false});
  try{
    await client.connect();
    await verifyTelegramClientOwner(client,String(ownerId));
    return await assertStorySlot(client,Api,await client.getInputEntity('me'));
  }finally{await client.disconnect().catch(()=>{});}
}
export function storyFailureCode(error){
  const raw=String(error?.errorMessage||error?.telegram?.description||error?.message||error||'');
  if(/MEDIA_FILE_INVALID|specified media file is invalid/i.test(raw))return 'MEDIA_FILE_INVALID';
  if(/STORY_BUSINESS_PUBLIC_ONLY/i.test(raw))return 'STORY_BUSINESS_PUBLIC_ONLY';
  if(/STORY_BUSINESS_PREMIUM_REQUIRED/i.test(raw))return 'STORY_BUSINESS_PREMIUM_REQUIRED';
  if(/PREMIUM_ACCOUNT_REQUIRED|premium account is required/i.test(raw))return 'PREMIUM_ACCOUNT_REQUIRED';
  if(/STORIES_TOO_MUCH/i.test(raw))return 'STORIES_TOO_MUCH';
  if(/STORY_SEND_FLOOD_WEEKLY/i.test(raw))return 'STORY_SEND_FLOOD_WEEKLY';
  if(/STORY_SEND_FLOOD_MONTHLY/i.test(raw))return 'STORY_SEND_FLOOD_MONTHLY';
  if(/STORY_SEND_FLOOD|FLOOD_WAIT/i.test(raw))return 'FLOOD_WAIT';
  if(/STORY_PRIVACY_DELETE_UNCONFIRMED|STORY_PUBLISH_RESULT_UNCERTAIN/i.test(raw))return 'STORY_PUBLISH_RESULT_UNCERTAIN';
  if(/STORY_PRIVACY_MISMATCH/i.test(raw))return 'STORY_PRIVACY_MISMATCH';
  if(/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|session is no longer authorized/i.test(raw))return 'SESSION_REVOKED';
  return null;
}

// The connected business bot is a separate, officially supported Telegram
// publisher. Only try it on a definitive pre-upload personal permission denial,
// never after an ambiguous send outcome, and never with default privacy.
export async function publishWithBusinessFallback({publishPersonal,publishBusiness,businessVerified,audience,selected=[],excluded=[]}){
  try{return await publishPersonal();}
  catch(error){
    if(businessVerified!==true||!['all','contacts','close','selected'].includes(audience)||
      error?.storyPermissionRejectedBeforeUpload!==true||storyFailureCode(error)!=='PREMIUM_ACCOUNT_REQUIRED')throw error;
    assertBusinessStoryAudience(audience,selected,excluded);
    console.info('[story-publish] business_route_after_personal_denial');
    try{return await publishBusiness();}
    catch(businessError){
      const code=storyFailureCode(businessError);
      console.warn('[story-publish] business_route_failed',JSON.stringify({code:code||'OTHER'}));
      if(code==='PREMIUM_ACCOUNT_REQUIRED')throw Error('STORY_BUSINESS_PREMIUM_REQUIRED');
      throw businessError;
    }
  }
}

export async function publishPhotoStoryUserSession({
  session,
  ownerId,
  imageBuffer,
  loadImageBuffer,
  caption = '',
  audience = 'contacts',
  selected = [],
  excluded = [],
  nonce,
  protect = false,
  mediaType = 'photo',
  videoEdit,
}) {
  if (!mtprotoConfigured()) throw new Error('Telegram account connection is not configured');
  if (!session) throw new Error('Telegram account is not connected');
  if (!/^\d{1,20}$/.test(String(ownerId||''))) throw new Error('TELEGRAM_OWNER_UNVERIFIED');

  const apiId = Number(process.env.TELEGRAM_API_ID);
  const apiHash = String(process.env.TELEGRAM_API_HASH || '');
  const [{ TelegramClient, Api }, { StringSession }, { CustomFile }] = await Promise.all([
    import('teleproto'),
    import('teleproto/sessions/index.js'),
    import('teleproto/client/uploads.js'),
  ]);

  const client = new TelegramClient(new StringSession(String(session)), apiId, apiHash, {
    connectionRetries: 3,
    useWSS: false,
  });

  try {
    await client.connect();
    const authorized = await client.checkAuthorization();
    if (!authorized) throw new Error('Telegram account session is no longer authorized');
    // The encrypted-session row is not sufficient: verify the live account
    // identity against the Telegram Mini App owner before uploading media.
    await verifyTelegramClientOwner(client, String(ownerId));

    const peer = await client.getInputEntity('me');
    await assertStorySlot(client,Api,peer);
    // "standard" depended on Business Bot API defaults. For a direct user session
    // we fail to the safer Contacts audience instead of widening visibility.
    const effectiveAudience = audience === 'standard' ? 'contacts' : audience;
    const privacy = await buildPrivacyRules(client, Api, effectiveAudience, selected, excluded);
    const source=typeof loadImageBuffer==='function'?await loadImageBuffer():imageBuffer;
    const media=await uploadStoryMedia(client,Api,CustomFile,source,mediaType,videoEdit);

    const randomId = deterministicRandomId('veto-user-session', nonce || crypto.randomUUID());
    const result = await client.invoke(new Api.stories.SendStory({
      peer,
      media,
      caption: caption ? caption.slice(0, 2048) : undefined,
      privacyRules: privacy.rules,
      randomId,
      period: STORY_PERIOD_SECONDS,
      noforwards: Boolean(protect),
    }));

    const idUpdate = result?.updates?.find(item =>
      item?.className === 'UpdateStoryID'
      || item?.randomId?.toString?.() === randomId.toString()
    );
    const storyUpdate = result?.updates?.find(item => item?.story?.id);
    let storyId = idUpdate?.id ?? storyUpdate?.story?.id ?? null;

    // An absent storyId is NOT evidence that the owner's latest Story is ours.
    // Guessing the newest ID risks confirming or deleting an unrelated Story.
    if (!storyId) throw new Error('STORY_PUBLISH_RESULT_UNCERTAIN: Проверь свои Stories в Telegram. Не публикуй повторно, пока не убедишься в результате.');

    if (!Number.isInteger(Number(storyId)) || Number(storyId) <= 0) {
      throw new Error('Telegram опубликовал Story, но не вернул её ID. Повтори действие через несколько секунд.');
    }

    const privacyVerification = await verifyStoryPrivacy(client, peer, Number(storyId), effectiveAudience, privacy.rules);
    if (!privacyVerification.verified) {
      await client.api.stories.deleteStories({ peer, id: [Number(storyId)] }).catch(() => {throw Error('STORY_PRIVACY_DELETE_UNCONFIRMED: Проверь и удали историю в Telegram.');});
      const error = new Error(`STORY_PRIVACY_MISMATCH:${effectiveAudience}`);
      error.privacyVerification = privacyVerification;
      throw error;
    }

    return {
      id: Number(storyId),
      transport: 'user-session',
      skippedExcluded: privacy.skippedExcluded,
      skippedSelected: privacy.skippedSelected,
      privacyVerified: true,
      verifiedAudience: effectiveAudience,
    };
  } finally {
    await client.disconnect().catch(() => {});
  }
}


export async function deleteStoryUserSession({ session, storyId }) {
  if (!mtprotoConfigured()) throw new Error('Telegram account connection is not configured');
  if (!session) throw new Error('Telegram account is not connected');
  const id = Number(storyId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('Invalid Story ID');

  const apiId = Number(process.env.TELEGRAM_API_ID);
  const apiHash = String(process.env.TELEGRAM_API_HASH || '');
  const [{ TelegramClient }, { StringSession }] = await Promise.all([
    import('teleproto'),
    import('teleproto/sessions/index.js'),
  ]);
  const client = new TelegramClient(new StringSession(String(session)), apiId, apiHash, {
    connectionRetries: 3,
    useWSS: false,
  });

  try {
    await client.connect();
    const authorized = await client.checkAuthorization();
    if (!authorized) throw new Error('Telegram account session is no longer authorized');
    const peer = await client.getInputEntity('me');
    await client.api.stories.deleteStories({ peer, id: [id] });
    return { deleted: true, id, transport: 'user-session' };
  } finally {
    await client.disconnect().catch(() => {});
  }
}

export function friendlyPublishError(description = '') {
  const d = String(description);
  if (/MEDIA_FILE_INVALID|specified media file is invalid/i.test(d)) return 'Telegram отклонил медиафайл. Попробуй выбрать исходное фото или видео заново. Менять аудиторию не нужно.';
  if (/STORY_BUSINESS_PUBLIC_ONLY/i.test(d)) return 'Telegram через бизнес-бота публикует истории публично. Закрытая аудитория и исключения не поддерживаются. Файл не отправлен. Отправь /public в боте или нажми «Опубликовать публично» в PWA, затем повтори отправку.';
  if (/STORY_BUSINESS_PREMIUM_REQUIRED/i.test(d)) return 'Telegram отклонил публикацию и через подключённого бизнес-бота: для этого аккаунта требуется Premium.';
  if (/PREMIUM_ACCOUNT_REQUIRED|premium account is required/i.test(d)) return 'Telegram отклонил публикацию: для данного аккаунта или клиента требуется Premium. Проверь публикацию в обычном Telegram.';
  if (/STORIES_TOO_MUCH/i.test(d)) return 'Достигнут лимит активных Stories. Удали одну Story или дождись, пока старая истечёт.';
  if (/STORY_SEND_FLOOD_WEEKLY/i.test(d)) return 'Достигнут недельный лимит Stories для этого аккаунта.';
  if (/STORY_SEND_FLOOD_MONTHLY/i.test(d)) return 'Достигнут месячный лимит Stories для этого аккаунта.';
  if (/STORY_SEND_FLOOD|FLOOD_WAIT/i.test(d)) return 'Telegram временно ограничил публикации. Нужно подождать.';
  if (/BUSINESS_CONNECTION_INVALID|Business connection is disabled/i.test(d)) return 'Business-подключение Telegram устарело или отключено.';
  if (/session is no longer authorized|AUTH_KEY_UNREGISTERED|SESSION_REVOKED/i.test(d)) return 'Подключение Telegram истекло. Подключи аккаунт заново через QR или номер.';
  if (/can_manage_stories|Нет права/i.test(d)) return 'Нет разрешения «Управление историями».';
  if (/PHOTO_INVALID_DIMENSIONS|IMAGE_PROCESS_FAILED|unsupported image format/i.test(d)) return 'Telegram не принял изображение. Попробуй JPG, PNG или WEBP.';
  if (/STORY_PRIVACY_DELETE_UNCONFIRMED/i.test(d)) return 'Telegram не подтвердил приватность или удаление. Немедленно проверь историю в Telegram.';
  if (/STORY_PRIVACY_MISMATCH:contacts/i.test(d)) return 'Telegram не подтвердил режим «Контакты», поэтому Story автоматически удалена и не была оставлена с неправильной аудиторией. Попробуй ещё раз.';
  if (/STORY_PRIVACY_MISMATCH/i.test(d)) return 'Telegram не подтвердил выбранную приватность Story, поэтому публикация автоматически удалена.';
  if (/STORY_PRIVACY_INVALID|PRIVACY/i.test(d)) return 'Telegram не принял выбранную аудиторию. Проверь список людей.';
  if (/BOT_ACCESS_FORBIDDEN/i.test(d)) return 'Telegram запретил эту операцию через текущее Business-подключение.';
  if (/STORY_PUBLISH_RESULT_UNCERTAIN|Story ID|не вернул её ID/i.test(d))
    return 'Telegram не подтвердил ID опубликованной Story. Проверь свои Stories перед повторной отправкой — публикация могла пройти.';
  if (/ETIMEDOUT|ECONNRESET|EAI_AGAIN|socket hang up|network|fetch failed|слишком долго/i.test(d)) {
    return 'Неизвестно, дошла ли публикация до Telegram. Сначала проверь свои Stories, чтобы не опубликовать дубль.';
  }
  if (!d || d.length > 180 || /at \w+|node:|\/var\/task|TypeError|ReferenceError/i.test(d)) {
    return 'Не удалось завершить публикацию. Попробуй ещё раз — настройки и подпись сохранены.';
  }
  return d;
}


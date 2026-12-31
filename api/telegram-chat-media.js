import {batchProfilePhotos} from '../lib/vetogram-private-inbox.js';
import {privateRequestUser} from '../lib/vetogram-private-auth.js';
import { validateTelegramMiniApp } from '../lib/telegram-miniapp-auth.js';
import { getViewerSession } from '../lib/viewer-sync-store.js';
import { openJson } from '../lib/viewer-sync-crypto.js';
import { withBackupClient } from '../lib/telegram-history-backup.js';
import { verifyTelegramClientOwner, telegramOwnerError } from '../lib/telegram-owner-runtime.js';

const BOT=String(process.env.TELEGRAM_BOT_TOKEN||'');
const AVATAR_LIMIT=180*1024;
const PHOTO_LIMIT=4*1024*1024;
const ATTACHMENT_LIMIT=4*1024*1024;
const MAX_DIALOGS=500;
const validId=value=>/^-?\d{1,22}$/.test(String(value||''));
const safeId=value=>String(value?.toString?.()||value||'');
function deny(res,status,msg){
  res.setHeader('Cache-Control','private,no-store,max-age=0');
  return res.status(status).json({ok:false,error:msg});
}
async function getPhoto(client,dialog,messageId) {
  const id=Number(messageId);
  if(!Number.isSafeInteger(id)||id<1)return null;
  const messages=await client.getMessages(dialog.entity,{ids:[id]});
  const message=Array.isArray(messages)?messages.find(m=>Number(m?.id)===id):null;
  if(!message?.photo && !/Photo/i.test(String(message?.media?.className||'')))return null;
  const documentedSize=Number(message?.media?.photo?.sizes?.at?.(-1)?.size||0);
  if(documentedSize>PHOTO_LIMIT)return null;
  return client.downloadMedia(message,{
    progressCallback:(loaded,total)=>{
      if(Number(loaded)>PHOTO_LIMIT||Number(total)>PHOTO_LIMIT)
        throw new Error('media_limit');
    },
  });
}
async function getAttachment(client,dialog,messageId) {
  const id=Number(messageId);
  if(!Number.isSafeInteger(id)||id<1)return null;
  const messages=await client.getMessages(dialog.entity,{ids:[id]});
  const msg=Array.isArray(messages)?messages.find(m=>Number(m?.id)===id):null;
  const doc=msg?.media?.document;
  if(!doc||!Number.isFinite(Number(doc.size))||Number(doc.size)>ATTACHMENT_LIMIT
     ||Number(doc.size)<1)return null;
  const original=String(doc.mimeType||'').toLowerCase();
  // Fixed safe content types prevent arbitrary Telegram attachments from
  // being treated as HTML or executable content in the StoryLab origin.
  const accepted=new Set(['audio/ogg','audio/webm','audio/mpeg','audio/mp4',
    'video/mp4','video/webm','image/webp','image/png','image/jpeg',
    'application/pdf','text/plain','application/zip']);
  const mime=accepted.has(original)?original:'application/octet-stream';
  const raw=await client.downloadMedia(msg,{
    progressCallback:(current,total)=>{
      if(Number(current)>ATTACHMENT_LIMIT||Number(total)>ATTACHMENT_LIMIT)
        throw new Error('attachment_too_large');
    },
  });
  const buffer=Buffer.isBuffer(raw)?raw:raw instanceof Uint8Array?Buffer.from(raw):null;
  return buffer&&buffer.length>0&&buffer.length<=ATTACHMENT_LIMIT?{buffer,mime}:null;
}
async function getAvatar(client,dialog) {
  if(!dialog?.entity?.photo)return null;
  return client.downloadProfilePhoto(dialog.entity,{isBig:false});
}
export default async function handler(req,res){
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Cache-Control','private,no-store,max-age=0');
  if(req.method!=='POST')return deny(res,405,'Method not allowed');
  if(!BOT)return deny(res,503,'Telegram не подключён');
  const owner=validateTelegramMiniApp(String(req.headers['x-telegram-init-data']||''),BOT) || (!req.headers['x-telegram-init-data'] ? privateRequestUser(req,BOT) : null);
  if(!owner?.id)return deny(res,401,'Открой VETO внутри Telegram');
  let body={};
  try { body=typeof req.body==='string'?JSON.parse(req.body):req.body||{}; }
  catch { return deny(res,400,'Некорректный запрос'); }
  const chatId=String(body.chatId||''),action=String(body.action||'');
  const batch=action==='avatars';
  const previews=action==='previews';
  const messageIds=previews&&Array.isArray(body.messageIds)?[...new Set(body.messageIds)]:[];
  if(previews&&(!messageIds.length||messageIds.length>6||messageIds.some(n=>!Number.isSafeInteger(n)||n<1||n>2147483647)))return deny(res,400,'Некорректные сообщения');
  const ids=batch&&Array.isArray(body.chatIds)?[...new Set(body.chatIds.map(String))]:[];
  if(batch?(!ids.length||ids.length>10||ids.some(id=>!validId(id))):(!validId(chatId)||!previews&&!['avatar','photo','attachment'].includes(action)))
    return deny(res,400,'Некорректное фото или чат');
  const userId=String(owner.id);
  try{
    const session=await getViewerSession(userId);
    if(!session||session.status!=='active'
      ||String(session.telegram_account_user_id||'')!==userId)
      return deny(res,409,'Подключи личный Telegram в VETO');
    const credentials=await openJson(session.session_ciphertext,'session:'+userId);
    if(!credentials?.session)return deny(res,409,'Telegram-сессия недоступна');
    const result=await withBackupClient(credentials.session,async client=>{
      await verifyTelegramClientOwner(client,userId);
      // Never accept peer/access hashes from the browser: the dialog must be
      // reachable in the authenticated owner's real Telegram account.
      if(batch){
        const recent=await client.getDialogs({limit:65});
        const dialogs=ids.some(id=>!recent.some(d=>safeId(d.id)===id))?await client.getDialogs({limit:MAX_DIALOGS}):recent;
        return {avatars:await batchProfilePhotos(client,dialogs.filter(d=>ids.includes(safeId(d.id))).map(d=>[safeId(d.id),d.entity]))};
      }
      const recent=await client.getDialogs({limit:60});
      let dialog=recent.find(d=>safeId(d?.id)===chatId);
      if(!dialog){
        // Older but still supported conversations need the full fallback.
        const dialogs=await client.getDialogs({limit:MAX_DIALOGS});
        dialog=dialogs.find(d=>safeId(d?.id)===chatId);
      }
      if(!dialog)return null;
      if(previews){
        const messages=await client.getMessages(dialog.entity,{ids:messageIds});
        const photos={};
        for(let i=0;i<messages.length;i+=3)await Promise.all(messages.slice(i,i+3).map(async m=>{
          if(!m||!messageIds.includes(m.id)||m.media?.ttlSeconds||m.media?.spoiler)return;
          const sizes=(m.photo||m.media?.photo)?.sizes||[];
          const thumb=sizes.filter(s=>s.className==='PhotoSize'&&s.size>0&&s.size<=150000&&Math.max(s.w,s.h)<=800).sort((a,b)=>b.w-a.w)[0];
          if(!thumb)return;
          try{
            const bytes=Buffer.from(await client.downloadMedia(m,{thumb:thumb.type})||[]);
            if(bytes.length<=150000&&bytes[0]===255&&bytes[1]===216)photos[m.id]='data:image/jpeg;base64,'+bytes.toString('base64');
          }catch{}
        }));
        return {photos};
      }
      if(action==='attachment')return getAttachment(client,dialog,body.messageId);
      const raw=action==='avatar'
        ? await getAvatar(client,dialog)
        : await getPhoto(client,dialog,body.messageId);
      const max=action==='avatar'?AVATAR_LIMIT:PHOTO_LIMIT;
      const bytes=Buffer.isBuffer(raw)?raw:raw instanceof Uint8Array?Buffer.from(raw):null;
      return bytes&&bytes.length>0&&bytes.length<=max?{buffer:bytes,mime:'image/jpeg'}:null;
    });
    if(previews&&result)return res.status(200).json({ok:true,photos:result.photos});
    if(batch&&result)return res.status(200).json({ok:true,avatars:result.avatars});
    if(!result)return deny(res,404,'Вложение недоступно или превышает лимит 4 МБ');
    res.setHeader('Content-Type',result.mime);
    res.setHeader('Content-Disposition',action==='attachment'?'attachment; filename="storylab-attachment.bin"':'inline');
    res.setHeader('Content-Length',String(result.buffer.length));
    return res.status(200).end(result.buffer);
  }catch(error){
    const stop=telegramOwnerError(error);
    if(stop)return deny(res,stop.status,stop.error);
    const msg=String(error?.errorMessage||error?.message||'');
    if(/FLOOD_WAIT|429/i.test(msg))return deny(res,429,'Telegram ограничил загрузку фото');
    if(/AUTH_KEY|SESSION_REVOKED/i.test(msg))return deny(res,409,'Восстанови подключение Telegram');
    return deny(res,503,'Не удалось получить фото из Telegram');
  }
}

import {Api,utils} from 'teleproto';

// Stripped JPEGs are supplied by Telegram in the same owner-authorized RPC.
// No additional per-dialog download is needed for the first paint.
export function photoPreview(photo){
  const bytes=photo?.strippedThumb || photo?.sizes?.find(s=>s?.className==='PhotoStrippedSize')?.bytes;
  if(!bytes?.length || bytes.length>4096 || bytes[0]!==1)return null;
  try{return 'data:image/jpeg;base64,'+utils.strippedPhotoToJpg(Buffer.from(bytes)).toString('base64');}catch{return null;}
}
export function profilePreview(entity){
  return {hasAvatar:Boolean(entity?.photo&&entity.photo.className!=='UserProfilePhotoEmpty'&&entity.photo.className!=='ChatPhotoEmpty'),avatarPreview:photoPreview(entity?.photo)};
}
function peerSet(peers){
  const ids=new Set();
  for(const p of peers||[])try{ids.add(String(utils.getPeerId(p)));}catch{}
  return ids;
}
export function normalizeFolders(response){
  return (Array.isArray(response)?response:response?.filters||[]).filter(f=>Number.isSafeInteger(Number(f.id))&&Number(f.id)>0).map(f=>({
    id:'tg:'+Number(f.id),title:String(f.title?.text||f.title||'Папка').slice(0,80),
    include:peerSet([...(f.includePeers||[]),...(f.pinnedPeers||[])]),exclude:peerSet(f.excludePeers),
    contacts:!!f.contacts,nonContacts:!!f.nonContacts,groups:!!f.groups,broadcasts:!!f.broadcasts,bots:!!f.bots,
    excludeMuted:!!f.excludeMuted,excludeRead:!!f.excludeRead,excludeArchived:!!f.excludeArchived,
  }));
}
export function matchFolders(chat,entity,folders){
  return folders.filter(f=>{
    if(f.exclude.has(chat.id))return false;
    if(f.include.has(chat.id))return true;
    if(f.excludeMuted&&chat.muted||f.excludeRead&&!chat.unreadCount&&!chat.unreadMark||f.excludeArchived&&chat.archived)return false;
    return chat.type==='private'||chat.type==='saved'?(entity?.contact||entity?.self?f.contacts:f.nonContacts):
      chat.type==='group'?f.groups:chat.type==='channel'?f.broadcasts:chat.type==='bot'?f.bots:false;
  }).map(f=>f.id);
}
export async function dialogFolders(client){
  return normalizeFolders(await client.invoke(new Api.messages.GetDialogFilters()));
}
export async function batchProfilePhotos(client,entities){
  const avatars={};
  // Do not overwhelm Telegram or exceed the serverless response limit.
  for(let i=0;i<entities.length;i+=4)await Promise.all(entities.slice(i,i+4).map(async ([id,entity])=>{
    try{
      if(!profilePreview(entity).hasAvatar)return;
      const raw=await client.downloadProfilePhoto(entity,{isBig:false});
      const bytes=Buffer.from(raw||[]);
      if(bytes.length>0&&bytes.length<=180*1024&&bytes[0]===255&&bytes[1]===216)
        avatars[id]='data:image/jpeg;base64,'+bytes.toString('base64');
    }catch{}
  }));
  return avatars;
}

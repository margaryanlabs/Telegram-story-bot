'use strict';
const $=id=>document.getElementById(id);
const el=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!=null)e.textContent=String(text);return e;};
const buttons=(selector,fn)=>document.querySelectorAll(selector).forEach(b=>b.addEventListener('click',()=>fn(b)));
const setText=(id,text)=>{$(id).textContent=text??'';};
const show=(id,visible)=>{$(id).hidden=!visible;};
const isoDate=d=>d?new Date(d):null;
const time=d=>{const date=isoDate(d);return date&&!Number.isNaN(+date)?date.toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}):'';};
const day=d=>{const date=isoDate(d);return date&&!Number.isNaN(+date)?date.toLocaleDateString('ru-RU',{day:'numeric',month:'long'}):'';};
const initials=n=>String(n||'V').trim().split(/\s+/).slice(0,2).map(x=>x[0]).join('').toUpperCase();
const mediaNames={photo:'Фото',video:'Видео',voice:'Голосовое сообщение',audio:'Аудио',document:'Документ',sticker:'Стикер',video_note:'Видео',attachment:'Вложение'};
const ICONS={contrast:'<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" stroke="none"/>',plus:'<circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/>',back:'<path d="m15 18-6-6 6-6"/>',panel:'<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>',eye:'<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',clip:'<path d="M21 11.5 12.4 20a5.5 5.5 0 0 1-7.8-7.8L14 2.8a3.5 3.5 0 0 1 5 5L9.4 17.4a1.5 1.5 0 0 1-2.1-2.1l8.4-8.4"/>',mic:'<rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3"/>',send:'<path d="M12 19V5m-6 6 6-6 6 6"/>',close:'<path d="m18 6-12 12M6 6l12 12"/>',next:'<path d="m9 18 6-6-6-6"/>',search:'<circle cx="10.5" cy="10.5" r="6.8"/><path d="m16 16 4.5 4.5"/>'};
function icon(name){const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('fill','none');svg.setAttribute('stroke','currentColor');svg.setAttribute('stroke-width','1.65');svg.setAttribute('stroke-linecap','round');svg.setAttribute('stroke-linejoin','round');svg.setAttribute('aria-hidden','true');svg.innerHTML=ICONS[name];return svg;}
for(const [id,name] of Object.entries({'btn-theme-toggle':'contrast','btn-open-story-composer-top':'plus','btn-mobile-back':'back','btn-drawer-toggle':'panel','btn-close-drawer':'close','btn-cancel-reply':'close','btn-send-voice':'mic','btn-send-message':'send','btn-story-prev':'back','btn-story-next':'next'}))$(id).replaceChildren(icon(name));
$('attach-label').prepend(icon('clip'));$('attach-label').childNodes.forEach(n=>{if(n.nodeType===3)n.remove();});
for(const b of document.querySelectorAll('[data-close]'))b.replaceChildren(icon('close'));
$('btn-ghost-toggle').firstChild.replaceWith(icon('eye'));
document.querySelector('.search span').replaceChildren(icon('search'));

const state={epoch:0,authenticated:false,owner:null,chats:[],thread:null,folder:'all',messages:[],cache:new Map(),avatars:new Map(),avatarPending:new Set(),page:0,hasMore:false,deleted:null,privacy:null,storyState:null,contacts:[],storyIndex:null,drawer:'vault',showDeleted:true,canSend:false,reply:null,loadingList:false,loadingThread:false,inFlight:false,storyBusy:false,polling:false,controllers:new Set(),urls:new Set(),drafts:new Map(),retry:null};
let toastTimer,installPrompt,viewUrl,mediaUrl,storyFile,storyUrl,filter='original',videoDuration=0,mediaRecorder,recordingStream,recordingChunks=[],recordStarted=0,storyNonce=null,viewerGeneration=0;
let initData='';
try {initData=new URLSearchParams(location.hash.slice(1)).get('tgWebAppData')||'';}catch{}
const tokenHeaders=()=>({'content-type':'application/json','x-vetogram-private':'1',...(initData?{'x-telegram-init-data':initData}:{})});
async function request(name,body=null,{binary=false,timeout=30000,publicRequest=false}={}){
 const epoch=state.epoch,ctl=new AbortController();state.controllers.add(ctl);
 const timer=setTimeout(()=>ctl.abort(),timeout);
 try{
  const response=await fetch('/api/'+name,{method:body===null?'GET':'POST',credentials:'same-origin',headers:tokenHeaders(),cache:'no-store',...(body===null?{}:{body:JSON.stringify(body)}),signal:ctl.signal});
  if(epoch!==state.epoch)throw Error('Сессия изменена');
  if(binary&&response.ok)return await response.blob();
  const data=await response.json().catch(()=>({}));
  if(response.status===401&&!publicRequest){resetSession('Сессия истекла. Войди снова.');throw Error('Сессия истекла');}
  if(!response.ok||data.ok!==true)throw Object.assign(Error(data.error||'Не удалось получить ответ Telegram'),{status:response.status,code:data.code,uncertain:data.uncertain===true});
  return data;
 }catch(error){if(error.name==='AbortError')throw Object.assign(Error('Telegram отвечает слишком долго. Проверь результат перед повтором.'),{uncertain:true});throw error;}
 finally{clearTimeout(timer);state.controllers.delete(ctl);}
}
function toast(message){setText('toast',message);show('toast',true);clearTimeout(toastTimer);toastTimer=setTimeout(()=>show('toast',false),4200);}
function notice(message){setText('thread-notice',message);show('thread-notice',Boolean(message));}
function objectUrl(blob){const url=URL.createObjectURL(blob);state.urls.add(url);return url;}
function releaseUrl(url){if(url){URL.revokeObjectURL(url);state.urls.delete(url);}}
function resetSession(message){
 state.epoch++;cancelRecording();stopVoice(true);photoCache.clear();fullPhotos.clear();photoQueue.clear();photoObserver?.disconnect();mediaGeneration++;for(const ctl of state.controllers)ctl.abort();state.controllers.clear();
 if(mediaRecorder?.state==='recording'){mediaRecorder.onstop=null;mediaRecorder.stop();}recordingStream?.getTracks().forEach(t=>t.stop());recordingStream=null;
 for(const url of state.urls)URL.revokeObjectURL(url);state.urls.clear();
 for(const dialog of document.querySelectorAll('dialog[open]'))dialog.close();
 Object.assign(state,{authenticated:false,owner:null,chats:[],thread:null,messages:[],page:0,hasMore:false,deleted:null,privacy:null,storyState:null,contacts:[],storyIndex:null,canSend:false,reply:null,loadingList:false,loadingThread:false,inFlight:false,storyBusy:false,polling:false,retry:null,showDeleted:true,folder:'all'});
 state.folders=[];state.folderWarning=false;state.storyListBusy=false;state.avatarFull?.clear();avatarQueue.chat.clear();avatarQueue.story.clear();avatarObserver?.disconnect();state.listWarning='';state.deletedError='';state.storiesWarning='';state.storiesLoaded=false;state.cache.clear();state.avatars.clear();state.avatarPending.clear();state.drafts.clear();storyFile=null;storyUrl=null;viewUrl=null;mediaUrl=null;storyNonce=null;
 $('chat-list').replaceChildren();$('stories-strip').replaceChildren();$('messages-container').replaceChildren();$('drawer-content').replaceChildren();$('message-input').value='';$('pair-code').value='';$('chat-search').value='';$('composer-caption-input').value='';$('selected-people').value='';$('excluded-people').value='';$('composer-preview-img').removeAttribute('src');$('composer-preview-video').removeAttribute('src');$('story-viewer-media').replaceChildren();$('media-content').replaceChildren();$('app-root').classList.remove('thread-open');
 show('right-drawer',false);show('app-root',false);show('welcome-screen',true);show('pair-form',false);show('btn-enter-app',true);show('reply-bar',false);setText('auth-status',message||'Войди через свой Telegram.');
}
async function startAuth(){
 setText('auth-status','Проверяю защищённый вход…');
 try {const r=await request('private-session',null,{publicRequest:true,timeout:15000});enter(r.user);}
 catch(e){show('btn-enter-app',true);setText('auth-status',navigator.onLine?'Подключи свой Telegram один раз.':'Нет сети. Личные переписки не сохраняются офлайн.');}
}
async function beginPair(){
 const b=$('btn-enter-app');b.disabled=true;setText('auth-status','Создаю одноразовый вход…');
 try{const r=await request('private-session',{action:'begin'},{publicRequest:true});$('pair-link').href=r.botUrl;show('btn-enter-app',false);show('pair-form',true);$('pair-code').value='';setText('auth-status','Подтверди вход через бота.');}
 catch(e){setText('auth-status',e.message);}finally{b.disabled=false;}
}
$('btn-enter-app').onclick=beginPair;$('pair-restart').onclick=beginPair;
$('login-form').onsubmit=async e=>{e.preventDefault();const button=e.currentTarget.querySelector('button');button.disabled=true;setText('auth-status','Проверяю код…');try{const r=await request('private-session',{action:'complete',code:$('pair-code').value.trim()},{publicRequest:true});$('pair-code').value='';enter(r.user);}catch(error){setText('auth-status',error.message);}finally{button.disabled=false;}};
function enter(user){state.authenticated=true;state.owner=user.id;show('welcome-screen',false);show('app-root',true);setText('account-text','Подтверждённый вход · Telegram');renderStories();renderList();renderThread();void refreshList();void refreshStories();}
async function refreshList(next=false){
 if(!state.authenticated||state.loadingList||next&&($('story-composer-modal').open||(innerWidth<768&&$('app-root').classList.contains('thread-open'))))return;
 state.loadingList=true;const epoch=state.epoch;
 try{
  const page=0,r=await request('telegram-chats',{action:'list',page,privatePwa:true,full:next||state.chats.length>65},{timeout:60000});
  if(epoch!==state.epoch)return;
  const byId=new Map();for(const c of r.chats||[])byId.set(String(c.id),c);
  
  state.chats=[...byId.values()];state.page=page;state.hasMore=r.hasMore;state.listWarning=r.warning||'';
  if(r.folders){state.folders=r.folders;state.folderWarning=false;}else if(r.foldersUnavailable)state.folderWarning=true;
  for(const c of r.chats||[])if(c.avatarPreview&&!state.avatarFull?.has('chat:'+c.id))state.avatars.set('chat:'+c.id,c.avatarPreview);
  renderFolders();
  state.confirmedDeleted=r.connection?.confirmedDeleted??null;
  setText('total-intercepted-badge',state.confirmedDeleted===null?'Архив':'Сохранено удалённых: '+state.confirmedDeleted);
  if(r.connection?.accountName)setText('account-text',r.connection.accountName+(r.connection.username?' · @'+r.connection.username:''));
 }catch(e){if(epoch!==state.epoch)return;state.listWarning=e.message;}
 finally{if(epoch===state.epoch){state.loadingList=false;renderList();if(state.hasMore&&!next&&!state.listWarning)setTimeout(()=>void refreshList(true),750);}}
}
const avatarQueue={chat:new Set(),story:new Set()};let avatarTimer;const runningKinds=new Set();
const imageData=value=>typeof value==='string'&&/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(value);
const avatarObserver='IntersectionObserver' in window?new IntersectionObserver(entries=>{
 for(const entry of entries)if(entry.isIntersecting){avatarObserver.unobserve(entry.target);queueAvatar(entry.target.dataset.avatarKind,entry.target.dataset.avatarId);}
},{rootMargin:'120px'}):null;
function queueAvatar(kind,id){
 const key=kind+':'+id;if(!state.authenticated||state.avatarPending.has(key)||state.avatarFull?.has(key))return;
 avatarQueue[kind].add(String(id));avatarTimer??=setTimeout(flushAvatars,45);
}
function flushAvatars(){
 avatarTimer=null;
 for(const kind of ['chat','story'])void loadAvatarBatch(kind);
}
async function loadAvatarBatch(kind){
 if(runningKinds.has(kind)||!state.authenticated)return;
 const ids=[...avatarQueue[kind]].slice(0,10);if(!ids.length)return;
 const epoch=state.epoch;runningKinds.add(kind);
 for(const id of ids){avatarQueue[kind].delete(id);state.avatarPending.add(kind+':'+id);}
 try{
  const r=await request(kind==='story'?'telegram-stories':'telegram-chat-media',{action:'avatars',[kind==='story'?'userIds':'chatIds']:ids},{timeout:30000});
  if(epoch!==state.epoch)return;
  state.avatarFull??=new Set();
  for(const id of ids){
   const key=kind+':'+id,value=r.avatars?.[id];if(!imageData(value))continue;
   state.avatarFull.add(key);state.avatars.set(key,value);
   for(const node of document.querySelectorAll('[data-avatar-id]'))if(node.dataset.avatarKind===kind&&node.dataset.avatarId===id)paintAvatar(node,value);
   if(kind==='chat'&&String(state.thread?.id)===id)paintAvatar($('header-avatar'),value);
  }
 }catch{}finally{
  runningKinds.delete(kind);
  if(epoch===state.epoch)for(const id of ids)state.avatarPending.delete(kind+':'+id);
  if(avatarQueue[kind].size)avatarTimer??=setTimeout(flushAvatars,60);
 }
}
function paintAvatar(node,url){if(!url)return;const img=el('img');img.src=url;img.alt='';img.decoding='async';img.onerror=()=>{if(node.contains(img))node.textContent=node.dataset.initials||'V';};node.replaceChildren(img);}
function makeAvatar(name,id,kind='chat',hasAvatar=false){
 const avatar=el('span','avatar',initials(name));avatar.dataset.initials=initials(name);avatar.dataset.avatarKind=kind;avatar.dataset.avatarId=String(id||'');
 const url=state.avatars.get(kind+':'+id)||state.avatars.get(String(id));if(url)paintAvatar(avatar,url);
 if(hasAvatar&&id){if(avatarObserver)avatarObserver.observe(avatar);else queueAvatar(kind,String(id));}return avatar;
}
function renderFolders(){
 const tabs=$('folder-tabs'),scroll=tabs.scrollLeft;
 const all=[['all','Все'],['private','Личные'],['unread','Непрочитанные'],...(state.folders||[]).map(f=>[f.id,f.title]),['group','Группы'],['channel','Каналы'],['bot','Боты'],['archived','Архив'],['deleted','Удалённое']];
 tabs.replaceChildren(...all.map(([id,label])=>{const b=el('button',state.folder===id?'selected':'',label);b.type='button';b.dataset.folder=id;return b;}));tabs.scrollLeft=scroll;
}
function inFolder(c){const f=state.folder;return f==='all'||(f==='unread'?(c.unreadCount>0||c.unreadMark):f==='archived'?c.archived:f==='private'?c.type==='private'||c.type==='saved':f.startsWith('tg:')?c.folderIds?.includes(f):c.type===f);}
function renderList(){
 if(!state.authenticated)return;
 const list=$('chat-list'),q=$('chat-search').value.trim().toLowerCase(),scroll=list.scrollTop;
 for(const node of list.querySelectorAll('[data-avatar-id]'))avatarObserver?.unobserve(node);list.replaceChildren();
 if(state.folder==='deleted'){
  const items=(state.deleted||[]).filter(x=>[x.chatTitle,x.senderDisplayName,x.preview].join(' ').toLowerCase().includes(q));
  if(state.deletedError){const b=el('button','more',state.deletedError+' · Повторить');b.onclick=()=>loadDeleted();list.append(b);return;}if(!state.deleted){list.append(el('div','list-state','Загружаю сохранённые удаления…'));return;}
  if(!items.length)list.append(el('div','list-state','Нет сохранённых удалений по этому фильтру.'));
  for(const item of items){const row=chatRow({id:item.chatId,title:item.chatTitle||item.senderDisplayName||'Сохранённый чат',preview:item.preview||'Удалённое сообщение',date:item.deletedAt,deletedCount:1,archiveOnly:true},()=>openThread(String(item.chatId),item.chatTitle,item.messageId));list.append(row);}
  if(state.deletedMore){const btn=el('button','more','Ещё удалённые');btn.onclick=()=>loadDeleted(true);list.append(btn);}
  return;
 }
 const items=state.chats.filter(c=>inFolder(c)&&[c.title,c.preview,c.username].join(' ').toLowerCase().includes(q));
 if(!items.length&&!state.listWarning&&state.loadingList){for(let i=0;i<4;i++)list.append(el('div','loading'));return;}
 for(const c of items)list.append(chatRow(c,()=>openThread(String(c.id),c.title)));
 if(state.listWarning){const box=el('div','list-state',state.listWarning);const link=el('a','setting-link','Подключение в @Vetotg_bot ↗');link.href='https://t.me/Vetotg_bot';link.target='_blank';link.rel='noopener noreferrer';box.append(el('p'),link);list.append(box);}
 else if(!items.length)list.append(el('div','list-state',state.hasMore?'Загружаю остальные папки…':state.chats.length?'Ничего не найдено.':'Нет доступных переписок.'));
 if(state.folderWarning&&state.folder==='all')list.append(el('div','list-state','Папки Telegram временно недоступны. Обнови список.'));
 const more=el('button','more',state.loadingList?'Загрузка…':state.hasMore?'Загрузить ещё':'Обновить');more.disabled=state.loadingList;more.onclick=()=>refreshList(state.hasMore);list.append(more);list.scrollTop=scroll;
}
function chatRow(c,onClick){
 const row=el('button','chat-row'+(state.thread?.id===String(c.id)?' selected':''));row.type='button';
 const copy=el('div','chat-copy');const first=el('div','chat-line');first.append(el('strong','',c.title||'Telegram'),el('time','',time(c.date)));
 const prev=el('div','chat-preview',(c.lastMessageOut?'Вы: ':'')+(c.preview||'Нет текста'));
 const last=el('div','chat-line');last.append(prev);
 if(c.unreadCount)last.append(el('span','chat-count',c.unreadCount));else if(c.deletedCount)last.append(el('span','chat-count','◉ '+c.deletedCount));
 copy.append(first,last);row.append(makeAvatar(c.title,c.id,'chat',c.hasAvatar),copy);row.onclick=onClick;return row;
}
async function loadAvatar(chatId){
 if(!chatId||state.avatars.has('chat:'+chatId)||state.avatars.has(chatId)||state.avatarPending.has('chat:'+chatId)||state.thread?.archiveOnly)return;
 state.avatarPending.add('chat:'+chatId);const epoch=state.epoch;
 try{const blob=await request('telegram-chat-media',{action:'avatar',chatId},{binary:true,timeout:18000});if(epoch!==state.epoch||!blob.type.startsWith('image/'))return;state.avatars.set('chat:'+chatId,objectUrl(blob));if(state.thread?.id===chatId)renderHeader();for(const node of document.querySelectorAll('[data-avatar-id]'))if(node.dataset.avatarId===chatId&&node.dataset.avatarKind==='chat')paintAvatar(node,state.avatars.get('chat:'+chatId));}
 catch{}finally{if(epoch===state.epoch)state.avatarPending.delete('chat:'+chatId);}
}
function applyThread(r,id,prior=[]){
 if(state.thread?.id!==id)return;
 state.thread={...state.thread,...r.chat,id};state.canSend=r.canSend===true;
 state.messages=mergeMessages(prior,r.messages||[]);state.nextOffset=Number(r.nextOffsetId)||0;state.archiveOffset=Number(r.archiveNextOffset)||0;state.liveMore=Boolean(r.liveHasMore);state.archiveMore=Boolean(r.archiveHasMore);state.archiveDeferred=Boolean(r.archiveDeferred);
 state.cache.set(id,{messages:state.messages,thread:state.thread,canSend:state.canSend,nextOffset:state.nextOffset,archiveOffset:state.archiveOffset,liveMore:state.liveMore,archiveMore:state.archiveMore});
 if(state.cache.size>15)state.cache.delete(state.cache.keys().next().value);
}
const mergeMessages=(a,b)=>{const map=new Map(a.map(m=>[String(m.id),m]));for(const m of b)map.set(String(m.id),{...map.get(String(m.id)),...m});return [...map.values()].sort((a,b)=>(Date.parse(a.date)||0)-(Date.parse(b.date)||0)||Number(a.id)-Number(b.id));};
async function openThread(id,title,focusId=null){
 if(state.thread){state.drafts.set(state.thread.id,$('message-input').value);}
 if(mediaRecorder&&state.thread?.id===id)return;
 if(state.thread?.id!==id){cancelRecording();stopVoice();photoQueue.clear();mediaGeneration++;}
 pollDelay=6000;pollAfter=Date.now()+6000;state.thread={id,type:state.chats.find(c=>String(c.id)===id)?.type,title:title||state.chats.find(c=>String(c.id)===id)?.title||'Telegram'};const old=state.cache.get(id);
 state.messages=old?.messages||[];state.liveMore=Boolean(old?.liveMore);state.archiveMore=Boolean(old?.archiveMore);state.nextOffset=old?.nextOffset||0;state.archiveOffset=old?.archiveOffset||0;state.canSend=old?.canSend===true;state.reply=null;show('reply-bar',false);state.showDeleted=true;state.loadingThread=true;
 $('message-input').value=state.drafts.get(id)||'';$('app-root').classList.add('thread-open');notice('');renderHeader();renderList();renderThread(true);
 const epoch=state.epoch;
 try{
  const r=await request('telegram-chats',{action:'thread',chatId:id,fastLive:true,privatePwa:true},{timeout:30000});
  if(epoch!==state.epoch||state.thread?.id!==id)return;
  applyThread(r,id,[]);state.loadingThread=false;notice(r.warning||'');renderHeader();renderThread(true);void loadAvatar(id);
  if(r.archiveDeferred)void fetchArchive(id,focusId);
  else if(focusId)focusMessage(focusId);
 }catch(e){if(epoch!==state.epoch||state.thread?.id!==id)return;state.loadingThread=false;state.canSend=false;notice(e.message);renderThread();renderHeader();}
}
async function fetchArchive(id,focusId){
 const epoch=state.epoch;
 try{const r=await request('telegram-chats',{action:'thread_archive',chatId:id,archiveOffset:0});
 if(epoch!==state.epoch||state.thread?.id!==id)return;
 state.messages=mergeMessages(state.messages,r.messages||[]);state.archiveMore=Boolean(r.archiveHasMore);state.archiveOffset=Number(r.archiveNextOffset)||0;state.archiveDeferred=false;renderHeader();renderThread(!focusId);if(focusId)focusMessage(focusId);if(!$('right-drawer').hidden)renderDrawer();}
 catch(e){if(epoch===state.epoch&&state.thread?.id===id)notice('Архив: '+e.message);}
}
function focusMessage(id){document.getElementById('msg-'+Number(id))?.scrollIntoView({block:'center',behavior:'smooth'});}
function renderHeader(){
 const t=state.thread,deleted=state.messages.filter(m=>m.deleted).length;
 $('header-avatar').replaceChildren(...makeAvatar(t?.title,t?.id).childNodes);
 if(!t)$('header-avatar').textContent='V';
 setText('header-name',t?.title||'VETOGRAM Private');setText('header-status',state.loadingThread?'Загрузка…':!t?'Выбери чат':t.archiveOnly?'Сохранённая копия':state.canSend?'Telegram':'Только чтение');
 setText('header-deleted-count',deleted);$('btn-ghost-toggle').disabled=!t;$('btn-ghost-toggle').setAttribute('aria-pressed',String(state.showDeleted));
 setText('ghost-ribbon-text',state.showDeleted?'Архивные сообщения видны':'Архивные сообщения скрыты');
 document.querySelector('.ghost-ribbon').hidden=!t||(!deleted&&state.showDeleted);
 for(const id of ['message-input','btn-send-message','chat-file-input','btn-send-voice'])$(id).disabled=!state.canSend||state.inFlight;
}
const voiceAudio=new Audio();let voiceActive='',voiceLoading='',voiceRequest=0;const voiceUrls=new Map();
const fmtSeconds=n=>n!==null&&n!==undefined&&n!==''&&Number.isFinite(Number(n))&&Number(n)>=0?Math.floor(Number(n)/60)+':'+String(Math.floor(Number(n)%60)).padStart(2,'0'):'–:––';
function stopVoice(clear=false){voiceRequest++;voiceAudio.pause();voiceActive='';voiceLoading='';voiceAudio.removeAttribute('src');voiceAudio.load();if(clear){for(const url of voiceUrls.values())releaseUrl(url);voiceUrls.clear();}}
function voiceKey(m){return state.thread?.id+':'+m.id+':'+(m.deleted||m.preservedOnly?'archive':'live');}
function syncVoice(){
 for(const node of document.querySelectorAll('.voice-player')){
  const active=node.dataset.key===voiceActive,loading=node.dataset.key===voiceLoading,playing=active&&!voiceAudio.paused;
  node.querySelector('.voice-toggle').textContent=loading?'…':playing?'Ⅱ':'▶';
  node.querySelector('.voice-toggle').setAttribute('aria-label',playing?'Пауза':'Воспроизвести');
  node.classList.toggle('playing',playing);
  const duration=active&&Number.isFinite(voiceAudio.duration)?voiceAudio.duration:Number(node.dataset.duration);
  const elapsed=active?voiceAudio.currentTime:0;
  node.querySelector('.voice-time').textContent=(active?fmtSeconds(elapsed)+' / ':'')+fmtSeconds(duration);
  const ratio=duration>0?Math.min(100,elapsed/duration*100):0;node.style.setProperty('--played',ratio+'%');
  const wave=node.querySelector('.voice-wave');wave.setAttribute('aria-valuenow',String(Math.round(ratio)));
  node.querySelector('.voice-speed').textContent=(active?voiceAudio.playbackRate:1)+'×';
 }
}
for(const e of ['play','pause','timeupdate','loadedmetadata','ended','ratechange'])voiceAudio.addEventListener(e,syncVoice);
async function toggleVoice(m){
 const key=voiceKey(m);if(voiceLoading===key)return;
 if(voiceActive===key&&voiceAudio.src){if(voiceAudio.paused){if(voiceAudio.ended)voiceAudio.currentTime=0;await voiceAudio.play().catch(()=>toast('Нажми ещё раз для воспроизведения'));}else voiceAudio.pause();return;}
 const id=state.thread?.id,epoch=state.epoch,requestId=++voiceRequest;voiceAudio.pause();voiceActive='';voiceLoading=key;syncVoice();
 try{
  let url=voiceUrls.get(key);if(!url){
   const blob=m.deleted||m.preservedOnly?await request('privacy-media?'+new URLSearchParams({chatId:id,messageId:m.id}),null,{binary:true,timeout:35000}):await request('telegram-chat-media',{action:'attachment',chatId:id,messageId:m.id},{binary:true,timeout:35000});
   if(epoch!==state.epoch||state.thread?.id!==id||requestId!==voiceRequest)return;
   if(!/^audio\//i.test(blob.type)&&blob.type!=='application/octet-stream')throw Error('Голосовое недоступно');
   url=objectUrl(blob);voiceUrls.set(key,url);
   if(voiceUrls.size>12){const oldest=voiceUrls.keys().next().value;releaseUrl(voiceUrls.get(oldest));voiceUrls.delete(oldest);}
  }
  if(epoch!==state.epoch||requestId!==voiceRequest)return;
  voiceActive=key;voiceAudio.src=url;voiceAudio.playbackRate=1;await voiceAudio.play().catch(()=>toast('Нажми для воспроизведения'));
 }catch(e){if(epoch===state.epoch&&requestId===voiceRequest)toast(e.message);}
 finally{if(requestId===voiceRequest){voiceLoading='';syncVoice();}}
}
function makeVoice(m){
 const node=el('div','voice-player');node.dataset.key=voiceKey(m);node.dataset.duration=m.voiceDuration??'';
 const play=el('button','voice-toggle','▶');play.type='button';play.setAttribute('aria-label','Воспроизвести голосовое');play.disabled=Boolean(m.deleted&&!m.mediaAvailable);play.onclick=()=>void toggleVoice(m);
 const content=el('div','voice-content'),wave=el('button','voice-wave');wave.type='button';wave.setAttribute('aria-label','Перемотать голосовое');wave.setAttribute('role','slider');wave.setAttribute('aria-valuemin','0');wave.setAttribute('aria-valuemax','100');wave.setAttribute('aria-valuenow','0');
 const peaks=Array.isArray(m.voiceWaveform)?m.voiceWaveform.filter(n=>Number.isFinite(n)).slice(0,48):[];
 if(peaks.length){wave.classList.add('has-wave');for(let i=0;i<peaks.length;i++){const bar=el('i');bar.style.setProperty('--amp',Math.max(3,Math.min(27,3+peaks[i]/31*24))+'px');wave.append(bar);}}else wave.classList.add('plain-wave');
 wave.onclick=e=>{if(voiceActive===node.dataset.key&&Number.isFinite(voiceAudio.duration)){const rect=wave.getBoundingClientRect();voiceAudio.currentTime=Math.max(0,Math.min(voiceAudio.duration,(e.clientX-rect.left)/rect.width*voiceAudio.duration));}};
 wave.onkeydown=e=>{if(voiceActive===node.dataset.key&&['ArrowLeft','ArrowRight'].includes(e.key)){e.preventDefault();voiceAudio.currentTime=Math.max(0,Math.min(voiceAudio.duration,voiceAudio.currentTime+(e.key==='ArrowRight'?5:-5)));}};
 const row=el('div','voice-details');row.append(el('span','voice-time',fmtSeconds(m.voiceDuration)));
 const speed=el('button','voice-speed','1×');speed.type='button';speed.setAttribute('aria-label','Скорость воспроизведения');speed.onclick=()=>{if(voiceActive===node.dataset.key)voiceAudio.playbackRate=voiceAudio.playbackRate===1?1.5:voiceAudio.playbackRate===1.5?2:1;};row.append(speed);
 content.append(wave,row);node.append(play,content);return node;
}
function selectReply(m){state.reply=m.id;setText('reply-text',m.text||mediaNames[m.media]||'Сообщение');show('reply-bar',true);$('message-input').focus();}
function renderThread(scrollEnd=false,keepTop=false){
 photoObserver?.disconnect();
 if(state.thread&&state.cache.has(state.thread.id))state.cache.get(state.thread.id).messages=state.messages;
 const root=$('messages-container'),oldHeight=root.scrollHeight,oldTop=root.scrollTop,nearBottom=oldHeight-oldTop-root.clientHeight<150;
 root.replaceChildren();
 if(!state.thread){root.append(el('div','empty-chat','Выбери переписку'));return;}
 if(state.loadingThread&&!state.messages.length){for(let i=0;i<5;i++)root.append(el('div','loading'));return;}
 if(state.liveMore||state.archiveMore){const btn=el('button','more','Предыдущие сообщения');btn.onclick=loadOlder;root.append(btn);}
 let prevDay='';
 const displayed=state.messages.filter(m=>state.showDeleted||!m.deleted);
 if(!displayed.length)root.append(el('div','empty-chat','Нет доступных сообщений.'));
 for(const m of displayed){
  const date=day(m.date);if(date&&date!==prevDay){root.append(el('div','day-divider',date));prevDay=date;}
  const row=el('article','msg-row'+(m.out?' out':''));row.id='msg-'+Number(m.id);
  const bubble=el('div','msg-bubble '+(m.deleted?'deleted-card':m.out?'bubble-out':'bubble-in'));
  if(m.deleted)bubble.append(el('span','msg-label','◉ Удалено · сохранённая копия'));
  else if(m.sender&&!m.out&&['group','channel'].includes(state.thread.type))bubble.append(el('span','msg-label',m.sender));
  if(m.replyTo)bubble.append(el('span','msg-label','Ответ на сообщение'));
  if(m.text)bubble.append(el('span','msg-text',m.text));
  if(m.media==='voice'){bubble.classList.add('voice-bubble');bubble.append(makeVoice(m));}else if(m.media){const btn=el('button','media-button',(mediaNames[m.media]||'Медиа')+(m.deleted&&!m.mediaAvailable?' · недоступно':' ›'));btn.disabled=Boolean(m.deleted&&!m.mediaAvailable);btn.onclick=()=>openMedia(m);const livePhoto=m.media==='photo'&&!m.deleted&&!m.preservedOnly&&!m.spoiler&&!m.ttlSeconds;
  const preview=(livePhoto&&photoCache.get(state.thread.id+':'+m.id))||m.photoPreview;
  if(livePhoto&&!photoCache.has(state.thread.id+':'+m.id)){btn.dataset.photoId=String(m.id);photoObserver?.observe(btn);}
  if(imageData(preview)){const thumb=el('img','message-photo-preview');thumb.src=preview;thumb.alt='Фото · открыть';thumb.loading='lazy';thumb.decoding='async';btn.replaceChildren(thumb,el('span','','Открыть фото'));}bubble.append(btn);}
  const meta=el('div','msg-meta');if(m.edited)meta.append(el('span','','изменено'));meta.append(el('time','',time(m.date)));
  if(!m.deleted&&!m.preservedOnly&&state.canSend){const reply=el('button','reply-button','↶');reply.type='button';reply.setAttribute('aria-label','Ответить на сообщение');reply.title='Ответить';reply.onclick=()=>selectReply(m);meta.append(reply);bubble.ondblclick=e=>{if(!e.target.closest('button'))selectReply(m);};}
  bubble.append(meta);row.append(bubble);root.append(row);
 }
 syncVoice();
 if(keepTop)root.scrollTop=oldTop+(root.scrollHeight-oldHeight);else if(scrollEnd||nearBottom)root.scrollTop=root.scrollHeight;else root.scrollTop=oldTop;
}
async function loadOlder(){
 if(!state.thread||state.loadingThread||(!state.liveMore&&!state.archiveMore))return;
 const id=state.thread.id,epoch=state.epoch;state.loadingThread=true;
 try{const r=await request('telegram-chats',{action:state.liveMore?'thread':'thread_archive',chatId:id,offsetId:state.nextOffset||0,archiveOffset:state.archiveOffset||0,liveExhausted:!state.liveMore});
 if(epoch!==state.epoch||state.thread?.id!==id)return;
 if(r.chat)applyThread(r,id,state.messages);else{state.messages=mergeMessages(state.messages,r.messages||[]);state.archiveMore=Boolean(r.archiveHasMore);state.archiveOffset=Number(r.archiveNextOffset)||0;}
 renderThread(false,true);renderHeader();
 }catch(e){if(epoch===state.epoch&&state.thread?.id===id)notice(e.message);}finally{if(epoch===state.epoch&&state.thread?.id===id)state.loadingThread=false;}
}
async function pollThread(){
 if(!state.authenticated||!state.thread||document.hidden||state.loadingThread||state.polling||state.inFlight||!state.canSend||state.storyBusy||$('story-composer-modal').open||$('story-viewer-modal').open|| (innerWidth<768&&!$('app-root').classList.contains('thread-open')))return;
 state.polling=true;const id=state.thread.id,epoch=state.epoch;
 try{const r=await request('telegram-chat-updates',{action:'poll_thread',chatId:id},{timeout:22000});if(epoch!==state.epoch||state.thread?.id!==id)return;
 const merged=mergeMessages(state.messages,r.messages||[]);const changed=JSON.stringify(merged)!==JSON.stringify(state.messages);
 pollDelay=changed?6000:Math.min(24000,pollDelay+3000);pollAfter=Date.now()+pollDelay;
 if(changed){state.messages=merged;renderThread();renderHeader();}}
 catch(e){if(epoch===state.epoch&&state.thread?.id===id&&e.status===429){pollAfter=Date.now()+60000;notice(e.message);}}
 finally{if(epoch===state.epoch)state.polling=false;}
}
$('btn-mobile-back').onclick=()=>{cancelRecording();stopVoice();$('app-root').classList.remove('thread-open');show('right-drawer',false);if(state.hasMore)void refreshList(true);};
$('btn-ghost-toggle').onclick=()=>{state.showDeleted=!state.showDeleted;renderHeader();renderThread();};
$('btn-cancel-reply').onclick=()=>{state.reply=null;show('reply-bar',false);};
$('chat-search').oninput=renderList;
$('folder-tabs').onclick=e=>{const b=e.target.closest('button[data-folder]');if(!b)return;state.folder=b.dataset.folder;buttonsActive('#folder-tabs button',b);$('chat-list').scrollTop=0;if(state.folder==='deleted')void loadDeleted();renderList();};renderFolders();
function buttonsActive(selector,b){document.querySelectorAll(selector).forEach(x=>x.classList.toggle('selected',x===b));}
async function loadDeleted(next=false){
 const epoch=state.epoch;
 try{const r=await request('privacy',{action:'list_deleted',limit:120,offset:next?(state.deleted||[]).length:0});if(epoch!==state.epoch)return;state.deletedError='';state.deleted=next?[...(state.deleted||[]),...(r.items||[])]:r.items||[];state.deletedMore=Boolean(r.hasMore);renderList();if(!$('right-drawer').hidden)renderDrawer();}
 catch(e){if(epoch===state.epoch){state.deletedError=e.message;renderList();toast(e.message);}}
}
function openDrawer(mode='vault'){state.drawer=mode;show('right-drawer',true);const tab=document.querySelector('[data-drawer="'+mode+'"]');buttonsActive('.drawer-tabs button',tab);renderDrawer();if(mode==='privacy')void loadPrivacy();if(mode==='vault'&&!state.thread)void loadDeleted();}
$('btn-drawer-toggle').onclick=()=>{$('right-drawer').hidden?openDrawer():show('right-drawer',false);};$('btn-open-vault-direct').onclick=()=>openDrawer();$('btn-close-drawer').onclick=()=>show('right-drawer',false);
buttons('.drawer-tabs button',b=>openDrawer(b.dataset.drawer));
async function loadPrivacy(){
 const epoch=state.epoch;
 try{const r=await request('privacy');if(epoch!==state.epoch)return;if(!r.degraded)state.privacy=r.settings;renderDrawer();if(r.degraded)toast(r.storageError||'Архив временно недоступен');}
 catch(e){if(epoch===state.epoch)toast(e.message);}
}
function renderDrawer(){
 const node=$('drawer-content');node.replaceChildren();
 if(state.drawer==='privacy'){
  if(!state.privacy){node.append(el('div','list-state','Проверяю доступ к Private…'));return;}
  for(const [key,title] of [['antiDelete','Сохранять удалённые сообщения'],['editHistory','Сохранять историю правок'],['ghostInbox','Показывать архив в чатах'],['notifyDeletes','Уведомления об удалении'],['notifyEdits','Уведомления о правках']]){
   const label=el('label','check'),input=el('input');input.type='checkbox';input.checked=Boolean(state.privacy[key]);label.append(input,el('span','',title));node.append(label);
   input.onchange=async()=>{input.disabled=true;const epoch=state.epoch;try{const r=await request('privacy',{action:'update_settings',settings:{[key]:input.checked}});if(epoch===state.epoch){state.privacy=r.settings;renderDrawer();}}catch(e){if(epoch===state.epoch){input.checked=!input.checked;toast(e.message);}}finally{input.disabled=false;}};
  }
  node.append(el('p','small','Сохраняются только доступные ранее копии из подключённых чатов. Старые удаления восстановить нельзя.'));
  const link=el('a','setting-link','Настройка подключения в боте ↗');link.href='https://t.me/Vetotg_bot';link.target='_blank';link.rel='noopener noreferrer';node.append(link);return;
 }
 const items=state.thread?state.messages.filter(m=>state.drawer==='media'?Boolean(m.media):Boolean(m.deleted)):(state.deleted||[]);
 if(!items.length){node.append(el('div','list-state',state.drawer==='media'?'Нет доступных медиа.':'Нет сохранённых удалений.'));return;}
 for(const m of items){const card=el('button','drawer-card');card.append(el('strong','',m.text||m.preview||mediaNames[m.media]||'Сообщение'),el('small','',day(m.date||m.deletedAt)+' '+time(m.date||m.deletedAt)));card.onclick=()=>{if(state.drawer==='media')void openMedia(m);else if(state.thread){focusMessage(m.id);if(innerWidth<1050)show('right-drawer',false);}else void openThread(String(m.chatId),m.chatTitle,m.messageId);};node.append(card);}
}
const photoCache=new Map(),photoQueue=new Set(),fullPhotos=new Map();
let photoTimer,photoBusy=false,mediaGeneration=0;
const photoObserver='IntersectionObserver'in window?new IntersectionObserver(entries=>{
 for(const e of entries)if(e.isIntersecting&&e.target.isConnected){
  photoObserver.unobserve(e.target);photoQueue.add(Number(e.target.dataset.photoId));
  photoTimer??=setTimeout(loadPhotos,100);
 }
},{root:$('messages-container'),rootMargin:'160px'}):null;
async function loadPhotos(){
 photoTimer=null;
 if(photoBusy||!state.thread||!state.authenticated)return;
 const epoch=state.epoch,chatId=state.thread.id,messageIds=[...photoQueue].slice(0,6);
 if(!messageIds.length)return;
 messageIds.forEach(id=>photoQueue.delete(id));photoBusy=true;
 try{
  const r=await request('telegram-chat-media',{action:'previews',chatId,messageIds});
  if(epoch!==state.epoch||state.thread?.id!==chatId)return;
  const root=$('messages-container'),bottom=root.scrollHeight-root.scrollTop-root.clientHeight<100;
  for(const id of messageIds){
   const src=r.photos?.[id];if(!imageData(src))continue;
   const btn=root.querySelector('[data-photo-id="'+id+'"]');if(!btn)continue;
   photoCache.set(chatId+':'+id,src);if(photoCache.size>60)photoCache.delete(photoCache.keys().next().value);
   const img=el('img','message-photo-preview');img.alt='Открыть фото';img.decoding='async';
   if(bottom)img.onload=()=>{if(img.isConnected&&root.scrollHeight-root.scrollTop-root.clientHeight<330)root.scrollTop=root.scrollHeight;};
   img.src=src;btn.replaceChildren(img);
  }
 }catch{}finally{photoBusy=false;if(photoQueue.size)photoTimer??=setTimeout(loadPhotos,120);}
}
async function openMedia(message){
 if(!state.thread)return;const epoch=state.epoch,id=state.thread.id;
 const generation=++mediaGeneration,key=id+':'+message.id,live=message.media==='photo'&&!message.deleted&&!message.preservedOnly;
 releaseUrl(mediaUrl);mediaUrl=null;$('media-content').replaceChildren(el('div','list-state','Загружаю защищённое медиа…'));setText('media-title',mediaNames[message.media]||'Вложение');$('media-dialog').showModal();
 const small=live&&(photoCache.get(key)||message.photoPreview);
 if(imageData(small)){const img=el('img');img.src=small;img.alt='Загрузка фото';$('media-content').replaceChildren(img);}
 try{const blob=live&&fullPhotos.has(key)?fullPhotos.get(key):message.deleted||message.preservedOnly
   ?await request('privacy-media?'+new URLSearchParams({chatId:id,messageId:message.id}),null,{binary:true})
   :await request('telegram-chat-media',{chatId:id,messageId:message.id,action:message.media==='photo'?'photo':'attachment'},{binary:true});
 if(epoch!==state.epoch||generation!==mediaGeneration||!$('media-dialog').open)return;
 if(live&&blob.type==='image/jpeg'&&blob.size<=4194304){fullPhotos.set(key,blob);if(fullPhotos.size>4)fullPhotos.delete(fullPhotos.keys().next().value);}
 const safe=/^(image\/(jpeg|png|webp|gif)|video\/(mp4|webm)|audio\/(mpeg|ogg|mp4|webm|wav))($|;)/i.test(blob.type);
 mediaUrl=objectUrl(blob);const node=$('media-content');node.replaceChildren();
 if(safe){const media=el(blob.type.startsWith('image/')?'img':blob.type.startsWith('video/')?'video':'audio');media.src=mediaUrl;media.controls=true;media.alt='Медиа';media.playsInline=true;node.append(media);}
 else{const a=el('a','primary','Скачать файл');a.href=mediaUrl;a.download='vetogram-attachment';node.append(a);}
 }catch(e){if(epoch===state.epoch&&generation===mediaGeneration&&$('media-dialog').open)$('media-content').replaceChildren(el('p','small',e.message));}
}
$('media-dialog').addEventListener('close',()=>{releaseUrl(mediaUrl);mediaUrl=null;$('media-content').replaceChildren();});
function readData(file){return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result));reader.onerror=()=>reject(Error('Не удалось прочитать файл'));reader.readAsDataURL(file);});}
async function send(file=null,kind=null,duration=0){
 if(state.inFlight||!state.canSend||!state.thread||mediaRecorder?.state==='recording')return;const text=kind==='voice'?'':$('message-input').value.trim();if(!text&&!file)return;
 const epoch=state.epoch,id=state.thread.id,replyTo=state.reply,key=[id,text,replyTo,file?.name,file?.size,file?.lastModified].join(':');
 const nonce=state.retry?.key===key?state.retry.nonce:crypto.randomUUID();
 state.inFlight=true;renderHeader();notice('Отправляю…');
 try{
  const payload={action:file?'send_media':'send_message',chatId:id,nonce,replyTo};
  if(file){if(file.size>2*1024*1024||!file.size)throw Error('Вложения в чат: до 2 МБ. Stories используют отдельную загрузку.');Object.assign(payload,{kind:kind||(file.type.startsWith('image/')?'photo':file.type.startsWith('video/')?'video':file.type.startsWith('audio/')?'audio':'document'),name:file.name,mime:file.type||'application/octet-stream',base64:(await readData(file)).split(',')[1],caption:text,duration});}
  else payload.message=text;
  if(epoch!==state.epoch||state.thread?.id!==id)return;
  const r=await request('telegram-send',payload,{timeout:45000});
  if(epoch!==state.epoch||state.thread?.id!==id)return;
  if(!r.sent)throw Object.assign(Error('Нет подтверждения Telegram. Проверь чат перед повтором.'),{uncertain:true});
  if(kind!=='voice'){$('message-input').value='';state.drafts.delete(id);}state.reply=null;state.retry=null;show('reply-bar',false);notice('');state.messages=mergeMessages(state.messages,[{id:r.messageId,date:new Date().toISOString(),out:true,text,media:file?payload.kind:null,voiceDuration:kind==='voice'?duration:null}]);pollDelay=6000;pollAfter=Date.now()+6000;renderThread(true);toast('Telegram подтвердил отправку');
 }catch(e){if(epoch===state.epoch&&state.thread?.id===id){if(e.uncertain||e instanceof TypeError)state.retry={key,nonce};notice(e.message);}}
 finally{if(epoch===state.epoch){state.inFlight=false;renderHeader();}}
}
$('composer').onsubmit=e=>{e.preventDefault();void send();};
$('message-input').onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&innerWidth>=768){e.preventDefault();void send();}};
$('chat-file-input').onchange=e=>{const file=e.target.files[0];e.target.value='';if(file&&confirm('Отправить файл «'+file.name+'» в этот чат?'))void send(file);};
let recordTimer,recordGeneration=0;
if(!$('voice-cancel')){
 const cancel=el('button','reply-button','Отменить запись');cancel.id='voice-cancel';cancel.hidden=true;cancel.type='button';$('composer').before(cancel);
}
function cancelRecording(){
 recordGeneration++;clearInterval(recordTimer);
 if(mediaRecorder){mediaRecorder.onstop=null;if(mediaRecorder.state==='recording')mediaRecorder.stop();}
 recordingStream?.getTracks().forEach(t=>t.stop());recordingStream=null;mediaRecorder=null;recordingChunks=[];
 $('btn-send-voice').replaceChildren(icon('mic'));show('voice-cancel',false);notice('');
}
$('voice-cancel').onclick=cancelRecording;
$('btn-send-voice').onclick=async()=>{
 if(mediaRecorder?.state==='recording'){mediaRecorder.stop();return;}
 if(!state.thread||!state.canSend||state.inFlight)return;
 if(!navigator.mediaDevices||!window.MediaRecorder){toast('Запись голоса недоступна в этом браузере');return;}
 const epoch=state.epoch,id=state.thread.id,generation=++recordGeneration;
 try{
  const stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true}});
  if(generation!==recordGeneration||epoch!==state.epoch||state.thread?.id!==id){stream.getTracks().forEach(t=>t.stop());return;}
  recordingStream=stream;
  const mime=['audio/ogg;codecs=opus','audio/webm;codecs=opus','audio/webm','audio/mp4'].find(x=>MediaRecorder.isTypeSupported(x));
  const recorder=mediaRecorder=new MediaRecorder(stream,{...(mime?{mimeType:mime}:{}),audioBitsPerSecond:40000});
  recordingChunks=[];recordStarted=Date.now();
  recorder.ondataavailable=e=>{if(generation===recordGeneration&&e.data.size)recordingChunks.push(e.data);};
  recorder.onerror=()=>{if(generation===recordGeneration){cancelRecording();toast('Запись прервана');}};
  recorder.onstop=()=>{
   if(generation!==recordGeneration||epoch!==state.epoch||state.thread?.id!==id)return;
   const type=recorder.mimeType.split(';')[0],duration=Math.min(70,Math.ceil((Date.now()-recordStarted)/1000));
   const file=new File(recordingChunks,'voice.'+(type.split('/')[1]||'webm'),{type});
   cancelRecording();if(!file.size)return toast('Запись пустая');
   if(confirm('Отправить голосовое · '+fmtSeconds(duration)+'?'))void send(file,'voice',duration);
  };
  recorder.start();setText('btn-send-voice','■');show('voice-cancel',true);
  const tick=()=>{const elapsed=Math.floor((Date.now()-recordStarted)/1000);notice('Запись '+fmtSeconds(elapsed)+' / 1:10 · ■ Остановить');if(elapsed>=69&&recorder.state==='recording')recorder.stop();};
  tick();recordTimer=setInterval(tick,500);
 }catch(e){if(generation===recordGeneration){cancelRecording();toast('Не удалось включить микрофон');}}
};
async function refreshStories(){
 if(state.storyListBusy)return;state.storyListBusy=true;const epoch=state.epoch;
 try{const r=await request('telegram-stories',{action:'list',privatePwa:true},{timeout:35000});if(epoch!==state.epoch)return;state.contacts=r.contacts||[];for(const p of state.contacts)if(p.avatarPreview&&!state.avatarFull?.has('story:'+p.userId))state.avatars.set('story:'+p.userId,p.avatarPreview);state.storiesLoaded=true;state.storiesWarning='';renderStories();}
 catch(e){if(epoch===state.epoch){state.storiesWarning=e.message;renderStories();}}finally{if(epoch===state.epoch)state.storyListBusy=false;}
}
function renderStories(){
 const strip=$('stories-strip');for(const node of strip.querySelectorAll('[data-avatar-id]'))avatarObserver?.unobserve(node);strip.replaceChildren();
 const add=el('button','story-person add-story');const ring=el('span','story-ring');ring.append(el('span','avatar','+'));add.append(ring,el('span','','Моя'));add.onclick=openStoryComposer;strip.append(add);
 for(const person of state.contacts){const name=person.displayName||person.name||person.username||'Telegram',b=el('button','story-person'),s=el('span','story-ring');s.append(makeAvatar(name,person.userId,'story',person.hasAvatar));b.append(s,el('span','',name));b.onclick=()=>openStoryViewer(person,0);strip.append(b);}
 setText('stories-count-label',state.storiesWarning?'Недоступно':state.storiesLoaded?state.contacts.length+' активных':'Загрузка…');
 if(state.storiesWarning)$('stories-count-label').title=state.storiesWarning;
}
async function refreshStoryState(){
 const epoch=state.epoch;try{const r=await request('miniapp',{action:'story_options'},{timeout:20000});if(epoch!==state.epoch)return;state.storyState=r.state;return r.state;}catch(e){if(epoch===state.epoch)throw e;}
}
const filterCss={original:'none',leica:'grayscale(100%) contrast(1.14)',noir:'grayscale(100%) contrast(1.36) brightness(.86)',film:'grayscale(100%) contrast(1.04) brightness(1.05) sepia(10%)',silver:'grayscale(100%) contrast(.94) brightness(1.14)'};
function businessPublicMode(){return state.storyState?.publishGate?.businessPublicOnly===true;}
function gateMessage(){return state.storyState?.publishGate?.allowed===false?state.storyState.publishGate.reason||'Telegram не разрешил публикацию.':!state.storyState?.storyPermission?'Подключи аккаунт Telegram.':'';}
function storyStatus(message=''){if(state.storyChecking&&!message){setText('story-status','Проверяю разрешение Telegram…');return;}const gate=gateMessage();setText('story-status',message||gate||(state.storyState?.publishGate?.businessPublicOnly?'Публичная история. После публикации измени аудиторию в Telegram.':''));$('story-status').classList.toggle('error',!message&&Boolean(gate));show('story-recheck',Boolean(gate)&&!state.storyBusy);}
function audienceChanged(){
 const publicOnly=businessPublicMode(),select=$('composer-privacy');
 if(publicOnly)select.value='all';
 select.disabled=publicOnly||state.storyBusy;
 const a=select.value;
 show('audience-selected',!publicOnly&&a==='selected');show('audience-excluded',!publicOnly&&(a==='all'||a==='contacts'));
 const label=publicOnly?'Все · публично':select.selectedOptions[0]?.textContent||'Выбрать';
 const n=publicOnly?0:(a==='selected'?$('selected-people'):['all','contacts'].includes(a)?$('excluded-people'):null)?.value.trim().split(/[\s,;]+/).filter(Boolean).length||0;
 setText('audience-summary',label+(n?(a==='selected'?' · '+n:' · кроме '+n):''));
 setText('btn-publish-story',publicOnly?'Опубликовать публично ↗':'Опубликовать историю ↗');
 $('btn-publish-story').disabled=state.storyBusy||state.storyChecking||!storyFile||!a||!state.storyState?.storyPermission||state.storyState?.publishGate?.allowed===false||(storyFile.type.startsWith('video/')&&!videoDuration);
}
async function checkStoryGate(applyOptions=false){
 if(state.storyChecking)return;state.storyChecking=true;
 setText('story-status','Проверяю разрешение Telegram…');$('btn-publish-story').disabled=true;show('story-recheck',false);$('story-status').classList.remove('error');
 try{const saved=await refreshStoryState();if(!saved||!$('story-composer-modal').open)return;
  if(applyOptions){$('composer-privacy').value=saved.audience==='standard'?'':saved.audience||'';$('selected-people').value=(saved.selected||[]).join(', ');$('excluded-people').value=(saved.excluded||[]).join(', ');$('composer-protect-toggle').checked=Boolean(saved.protect);$('audience-panel').open=!$('composer-privacy').value;}
  state.storyChecking=false;storyStatus();audienceChanged();}
 catch(e){state.storyChecking=false;state.storyState=null;setText('story-status',e.message);$('story-status').classList.add('error');show('story-recheck',true);audienceChanged();}
 finally{state.storyChecking=false;}
}
async function openStoryComposer(){if(!$('story-composer-modal').open)$('story-composer-modal').showModal();if(state.storyBusy)return;await checkStoryGate(!storyFile);}
$('story-recheck').onclick=()=>void checkStoryGate();
$('btn-open-story-composer-top').onclick=openStoryComposer;
$('composer-privacy').onchange=audienceChanged;
$('selected-people').oninput=audienceChanged;$('excluded-people').oninput=audienceChanged;
$('composer-caption-input').oninput=()=>setText('composer-preview-caption',$('composer-caption-input').value);
buttons('#composer-filter-options button',b=>{filter=b.dataset.filter;buttonsActive('#composer-filter-options button',b);$('composer-preview-img').style.filter=filterCss[filter];$('composer-preview-video').style.filter=filterCss[filter];setText('filter-current',b.textContent.trim());});
function setFilterThumbnails(url){for(const b of document.querySelectorAll('#composer-filter-options button')){const sample=b.querySelector('i');const img=el('img');img.src=url;img.alt='';img.style.filter=filterCss[b.dataset.filter];sample.replaceChildren(img);}}
function refreshTrim(source){const start=$('trim-start'),end=$('trim-end');let a=Number(start.value),b=Number(end.value);if(b-a<.5){if(source===start)start.value=String(Math.max(0,b-.5));else end.value=String(Math.min(videoDuration,a+.5));}a=Number(start.value);b=Number(end.value);if(b-a>60){if(source===start)end.value=String(Math.min(videoDuration,a+60));else start.value=String(Math.max(0,b-60));}a=Number(start.value);b=Number(end.value);$('trim-selection').style.left=(videoDuration?100*a/videoDuration:0)+'%';$('trim-selection').style.right=(videoDuration?100*(1-b/videoDuration):0)+'%';setText('trim-duration',fmtSeconds(b-a));setText('trim-in',fmtSeconds(a));setText('trim-out',fmtSeconds(b));audienceChanged();}
$('trim-start').oninput=e=>refreshTrim(e.target);$('trim-end').oninput=e=>refreshTrim(e.target);
$('story-preview-play').onclick=()=>{const v=$('composer-preview-video');if(v.paused){if(v.currentTime>=Number($('trim-end').value))v.currentTime=Number($('trim-start').value);v.play().catch(()=>{});}else v.pause();};
$('composer-preview-video').onplay=()=>$('story-preview-play').textContent='Ⅱ';
$('composer-preview-video').onpause=()=>$('story-preview-play').textContent='▶';
$('composer-file-input').onchange=e=>{
 const file=e.target.files[0];e.target.value='';if(!file)return;
 if(!/^image\/(jpeg|png|webp)$|^video\//.test(file.type)){toast('Выбери JPG, PNG, WEBP или видео');return;}
 if(file.size>100*1024*1024){toast('Исходное видео или фото должно быть до 100 МБ');return;}
 releaseUrl(storyUrl);storyFile=file;storyUrl=objectUrl(file);storyNonce=null;videoDuration=0;const video=file.type.startsWith('video/');
 show('story-placeholder',false);show('editor-media-tools',true);setText('story-change-label','Заменить');show('story-preview-play',video);show('composer-preview-img',!video);show('composer-preview-video',video);show('trim-controls',video);const media=video?$('composer-preview-video'):$('composer-preview-img');media.src=storyUrl;media.style.filter=filterCss[filter];
 if(video){storyStatus('Загружаю предпросмотр…');media.onloadeddata=()=>{try{const c=document.createElement('canvas');c.width=120;c.height=160;const ctx=c.getContext('2d');const f=Math.max(c.width/media.videoWidth,c.height/media.videoHeight),w=media.videoWidth*f,h=media.videoHeight*f;ctx.drawImage(media,(120-w)/2,(160-h)/2,w,h);setFilterThumbnails(c.toDataURL('image/jpeg',.8));}catch{}};media.onloadedmetadata=()=>{videoDuration=Number(media.duration);if(!Number.isFinite(videoDuration)||videoDuration<.5){setText('story-status','Не удалось проверить длительность');$('btn-publish-story').disabled=true;return;}const end=Math.min(videoDuration,60);$('trim-start').value='0';$('trim-start').max=String(videoDuration);$('trim-end').max=String(videoDuration);$('trim-end').value=String(Math.floor(end*1000)/1000);refreshTrim();storyStatus();audienceChanged();};media.onerror=()=>{setText('story-status','Формат видео не воспроизводится. Попробуй MP4.');$('btn-publish-story').disabled=true;};}
 else {setFilterThumbnails(storyUrl);storyStatus();}
 audienceChanged();
};
$('preview-trim').onclick=()=>{const v=$('composer-preview-video');v.currentTime=Number($('trim-start').value)||0;v.play().catch(()=>{});};
$('composer-preview-video').ontimeupdate=()=>{const v=$('composer-preview-video');const end=Number($('trim-end').value);if(end>0&&v.currentTime>=end)v.pause();};
function people(id){const values=$(id).value.split(/[\s,;]+/).filter(Boolean).map(v=>v.replace(/^@/,''));if(values.some(v=>!/^[A-Za-z0-9_]{1,80}$/.test(v)))throw Error('Введи корректные @username, разделяя запятыми.');return [...new Set(values)];}
const equal=(a,b)=>JSON.stringify(a||[])===JSON.stringify(b||[]);
async function photoData(){
 const img=new Image();img.src=storyUrl;await img.decode();const canvas=document.createElement('canvas');canvas.width=1080;canvas.height=1920;const ctx=canvas.getContext('2d');ctx.fillStyle='#000';ctx.fillRect(0,0,1080,1920);const scale=Math.min(1080/img.width,1920/img.height),w=img.width*scale,h=img.height*scale;ctx.filter=filterCss[filter];ctx.drawImage(img,(1080-w)/2,(1920-h)/2,w,h);let quality=.92,result=canvas.toDataURL('image/jpeg',quality);while(result.length>3.1*1024*1024&&quality>.45){quality-=.08;result=canvas.toDataURL('image/jpeg',quality);}return result;
}
async function publishStory(){
 if(state.storyBusy||!storyFile)return;const epoch=state.epoch,video=storyFile.type.startsWith('video/'),publicOnly=businessPublicMode(),audience=publicOnly?'all':$('composer-privacy').value;let uploadTicket=null;let publishStarted=false;
 try{
  if(!audience)throw Error('Выбери аудиторию.');
  const selected=!publicOnly&&audience==='selected'?people('selected-people'):null,excluded=!publicOnly&&['all','contacts'].includes(audience)?people('excluded-people'):[],protect=$('composer-protect-toggle').checked,caption=$('composer-caption-input').value;
  if(audience==='selected'&&!selected.length)throw Error('Добавь хотя бы одного пользователя.');
  const start=Number($('trim-start').value),end=Number($('trim-end').value);
  if(video&&(!Number.isFinite(videoDuration)||!videoDuration||!Number.isFinite(start)||!Number.isFinite(end)||start<0||end>videoDuration+.1||end-start<.5||end-start>60.001))throw Error('Выбери отрезок от 0,5 до 60 секунд.');
  if(!confirm(audience==='all'&&!excluded.length?'История будет публичной: её смогут увидеть все пользователи Telegram. Опубликовать?':'Опубликовать историю для выбранной аудитории?'))return;
  state.storyBusy=true;$('btn-publish-story').disabled=true;for(const e of $('story-composer-modal').querySelectorAll('input,textarea,select,button'))e.disabled=true;show('story-progress',true);$('story-progress').value=0;setText('story-status','Проверяю разрешения…');
  let s=state.storyState;if(!s?.storyPermission||s.publishGate?.allowed===false)throw Error(gateMessage()||'Нет разрешения на Stories.');
  const payload={action:'publish_story',mediaType:video?'video':'photo',caption,nonce:storyNonce||=crypto.randomUUID(),privatePwa:true,confirmedAudience:audience,confirmedSelected:selected||[],confirmedExcluded:excluded,confirmedProtect:protect,publicBusinessConfirmed:publicOnly};
  if(video){setText('story-status','Загружаю видео…');const upload=await request('miniapp',{action:'begin_story_video',size:storyFile.size},{timeout:45000});uploadTicket=upload.uploadTicket;
   const chunkSize=upload.chunkSize,total=Math.ceil(storyFile.size/chunkSize);let next=0,done=0;const source=storyFile;
   await Promise.all(Array.from({length:Math.min(3,total)},async()=>{while(next<total){const index=next++;if(epoch!==state.epoch)throw Error('Сессия изменена');const chunk=(await readData(source.slice(index*chunkSize,(index+1)*chunkSize))).split(',')[1];await request('miniapp',{action:'story_video_chunk',uploadTicket,index,chunk},{timeout:60000});$('story-progress').value=Math.min(90,Math.round(++done/total*90));setText('story-status','Загрузка видео · '+done+' из '+total);}}));

   Object.assign(payload,{uploadTicket,videoEdit:{filter,start,end}});
  }else payload.imageBase64=await photoData();
  if(epoch!==state.epoch)return;
  publishStarted=true;setText('story-status','Публикую в Telegram и проверяю аудиторию…');$('story-progress').value=94;
  const started=Date.now();const progressTimer=setInterval(()=>{if(epoch===state.epoch)setText('story-status','Telegram обрабатывает '+(video?'видео':'фото')+' · '+Math.floor((Date.now()-started)/1000)+' сек.');},1000);let r;try{r=await request('miniapp',payload,{timeout:280000});}catch(e){if(!e.uncertain&&!(e instanceof TypeError))throw e;const check=await request('miniapp',{action:'publish_status',nonce:payload.nonce},{timeout:15000}).catch(()=>null);if(check?.published)r=check;else if(check?.failure)throw Error(check.reason||'Telegram отклонил публикацию.');else throw Error('Результат пока не подтверждён. Проверь свои Stories в Telegram перед повторной отправкой.');}finally{clearInterval(progressTimer);}if(epoch!==state.epoch)return;if(!r.published||!r.storyId)throw Error('Telegram не подтвердил публикацию. Проверь свои Stories.');
  $('story-progress').value=100;toast(audience==='all'&&!excluded.length?'История опубликована публично. Измени аудиторию в Telegram.':'История опубликована в Telegram');state.storyState=r.state;storyNonce=null;storyFile=null;releaseUrl(storyUrl);storyUrl=null;$('story-composer-modal').close();show('story-placeholder',true);show('editor-media-tools',false);show('story-preview-play',false);setText('story-change-label','Выбрать медиа');show('composer-preview-img',false);show('composer-preview-video',false);show('trim-controls',false);$('composer-caption-input').value='';setText('composer-preview-caption','');void refreshStories();
 }catch(e){if(epoch===state.epoch){setText('story-status',e.message);$('story-status').classList.add('error');show('story-recheck',true);if(uploadTicket&&!publishStarted)void request('miniapp',{action:'cancel_story_video',uploadTicket}).catch(()=>{});}}
 finally{if(epoch===state.epoch){state.storyBusy=false;for(const e of $('story-composer-modal').querySelectorAll('input,textarea,select,button'))e.disabled=false;show('story-progress',false);audienceChanged();}}
}
$('btn-publish-story').onclick=publishStory;
$('story-composer-modal').addEventListener('cancel',e=>{if(state.storyBusy)e.preventDefault();});
$('story-composer-modal').addEventListener('close',()=>{$('composer-preview-video').pause();});
async function openStoryViewer(person,index){
 const stories=person.stories||[];if(index<0||index>=stories.length)return;const story=stories[index];state.storyIndex={person,index};const generation=++viewerGeneration,epoch=state.epoch;
 if(!$('story-viewer-modal').open)$('story-viewer-modal').showModal();releaseUrl(viewUrl);viewUrl=null;
 setText('story-viewer-author',person.displayName||person.username||'История');setText('story-viewer-caption',story.caption||'');$('btn-story-prev').disabled=index===0;$('btn-story-next').disabled=index===stories.length-1;
 const holder=$('story-viewer-media');holder.replaceChildren();if(imageData(story.poster)){const poster=el('img','story-poster');poster.src=story.poster;poster.alt='Предпросмотр';holder.append(poster);}const loading=el('div','list-state','Загружаю историю…');holder.append(loading);
 try{const args={userId:person.userId,storyId:story.id};let blob;if(story.kind==='video'&&story.size>4*1024*1024){
  const size=Number(story.size),chunkSize=2*1024*1024;if(size>100*1024*1024)throw Error('Открой это видео в Telegram: источник слишком большой для веб-просмотра.');
  const total=Math.ceil(size/chunkSize),parts=new Array(total);let next=0,done=0;
  await Promise.all(Array.from({length:Math.min(3,total)},async()=>{while(next<total){const i=next++;if(epoch!==state.epoch||generation!==viewerGeneration)throw Error('Просмотр закрыт');parts[i]=await request('telegram-stories',{action:'media_chunk',...args,offset:i*chunkSize},{binary:true,timeout:45000});if(generation===viewerGeneration)loading.textContent='Видео · '+Math.round(++done/total*100)+'%';}}));
  blob=new Blob(parts,{type:parts[0].type});
 }else blob=await request('telegram-stories',{action:'media',...args},{binary:true,timeout:45000});if(epoch!==state.epoch||generation!==viewerGeneration||!$('story-viewer-modal').open)return;
 if(!/^image\/(jpeg|png|webp)|^video\/(mp4|webm)/.test(blob.type))throw Error('Медиа недоступно');
 viewUrl=objectUrl(blob);const m=el(blob.type.startsWith('video/')?'video':'img');m.src=viewUrl;m.controls=true;m.playsInline=true;if(m.tagName==='VIDEO'){m.autoplay=true;m.muted=true;}m.alt='История';$('story-viewer-media').replaceChildren(m);}
 catch(e){if(epoch===state.epoch&&generation===viewerGeneration)$('story-viewer-media').replaceChildren(el('p','small',e.message));}
}
$('btn-story-prev').onclick=()=>{const s=state.storyIndex;if(s)void openStoryViewer(s.person,s.index-1);};$('btn-story-next').onclick=()=>{const s=state.storyIndex;if(s)void openStoryViewer(s.person,s.index+1);};
$('story-viewer-modal').addEventListener('close',()=>{viewerGeneration++;releaseUrl(viewUrl);viewUrl=null;$('story-viewer-media').replaceChildren();});
buttons('[data-close]',b=>{if(!state.storyBusy||b.dataset.close!=='story-composer-modal')$(b.dataset.close).close();});
$('brand-menu').onclick=()=>$('settings-dialog').showModal();
$('refresh-all').onclick=()=>{$('settings-dialog').close();void refreshList();void refreshStories();if(state.thread)void pollThread();};
$('logout').onclick=async()=>{try{await request('private-session',{action:'logout'},{publicRequest:true});initData='';resetSession('Выход выполнен.');}catch(e){toast(e.message);}};
try{if(localStorage.getItem('vetogram-private-theme')==='light')document.documentElement.classList.add('light-mono');}catch{}
$('btn-theme-toggle').onclick=()=>{const light=document.documentElement.classList.toggle('light-mono');try{localStorage.setItem('vetogram-private-theme',light?'light':'dark');}catch{}};
window.addEventListener('beforeinstallprompt',e=>{e.preventDefault();installPrompt=e;show('install-welcome',true);});
async function install(){if(installPrompt){const p=installPrompt;installPrompt=null;await p.prompt();}else $('install-dialog').showModal();}
$('install-button').onclick=install;$('install-welcome').onclick=install;$('install-top').onclick=install;
function installed(){return matchMedia('(display-mode: standalone)').matches||navigator.standalone===true;}
if(installed()){show('install-top',false);show('install-welcome',false);}
window.addEventListener('appinstalled',()=>{show('install-welcome',false);show('install-top',false);$('install-button').disabled=true;setText('install-button','VETOGRAM установлен');});
window.addEventListener('online',()=>{if(state.authenticated){void refreshList();void refreshStories();void pollThread();}else void startAuth();});
window.addEventListener('offline',()=>toast('Нет сети · данные не обновляются'));
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&state.authenticated)void pollThread();});
let pollDelay=6000,pollAfter=0;
setInterval(()=>{if(Date.now()>=pollAfter&&!document.hidden&&!state.polling){pollAfter=Date.now()+pollDelay;void pollThread();}},2000);
if('serviceWorker' in navigator)navigator.serviceWorker.register('/private/sw.js',{scope:'/private/',updateViaCache:'none'}).then(r=>r.update()).catch(()=>{});
void startAuth();

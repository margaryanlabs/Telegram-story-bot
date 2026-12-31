import test from 'node:test';
import assert from 'node:assert/strict';
import {Api} from 'teleproto';
import bigInt from 'big-integer';
import {normalizeFolders,matchFolders,photoPreview,profilePreview,batchProfilePhotos} from '../lib/vetogram-private-inbox.js';
import {readFileSync} from 'node:fs';
const peer=id=>new Api.InputPeerUser({userId:bigInt(id),accessHash:bigInt(1)});
test('Telegram folder names, explicit includes/excludes, and dynamic private chat rules are preserved',()=>{
 const folders=normalizeFolders({filters:[{id:2,title:{text:'Личное'},contacts:true,excludePeers:[peer(8)],includePeers:[peer(9)],excludeRead:true},{id:3,title:'Каналы',broadcasts:true}]});
 assert.deepEqual(folders.map(({id,title})=>({id,title})),[{id:'tg:2',title:'Личное'},{id:'tg:3',title:'Каналы'}]);
 assert.deepEqual(matchFolders({id:'6',type:'private',unreadCount:3},{contact:true},folders),['tg:2']);
 assert.deepEqual(matchFolders({id:'8',type:'private',unreadCount:3},{contact:true},folders),[]);
 assert.deepEqual(matchFolders({id:'9',type:'private',unreadCount:0},{contact:false},folders),['tg:2']);
 assert.deepEqual(matchFolders({id:'6',type:'private',unreadCount:0},{contact:true},folders),[]);
 assert.deepEqual(matchFolders({id:'-1001',type:'channel'},null,folders),['tg:3']);
});
test('Telegram profile previews originate from actual stripped bytes, no fake images',()=>{
 const stripped=Buffer.from([1,20,20,0,0,0]);const preview=photoPreview({strippedThumb:stripped});
 assert.match(preview,/^data:image\/jpeg;base64,/);
 assert.equal(photoPreview({strippedThumb:Buffer.from([2,1,1])}),null);
 assert.equal(profilePreview({photo:{className:'UserProfilePhotoEmpty'}}).hasAvatar,false);
});
test('bounded avatar batch returns only supplied authorized entities and safe JPEG bytes',async()=>{
 const avatars=await batchProfilePhotos({downloadProfilePhoto:async e=>e.bytes},[['1',{photo:{className:'UserProfilePhoto'},bytes:Buffer.from([255,216,255,217])}],['2',{photo:{className:'UserProfilePhoto'},bytes:Buffer.from('not jpeg')}],['3',{}]]);
 assert.deepEqual(Object.keys(avatars),['1']);
});
test('new PWA version bypasses old service worker shell and exposes install',()=>{
 const html=readFileSync('public/private/index.html','utf8'),sw=readFileSync('public/private/sw.js','utf8');
 assert.match(html,/id="install-top"/);assert.match(html,/private-v5\.js/);assert.match(sw,/shell-v5/);assert.match(sw,/private-v5\.js/);assert.doesNotMatch(sw,/[\x27"]\/api\//);
});

test('PWA recorder converts real WebM to Telegram Ogg Opus and rejects invalid input',async()=>{
 const {encodeVoice}=await import('../lib/vetogram-voice-encode.js');
 const {execFileSync}=await import('node:child_process');
 const {default:ffmpeg}=await import('@ffmpeg-installer/ffmpeg');
 const buffer=execFileSync(ffmpeg.path,['-v','error','-f','lavfi','-i','anullsrc','-t','1','-c:a','libopus','-f','webm','pipe:1']);
 const result=await encodeVoice({mime:'audio/webm',buffer,duration:1});
 const ogg=Buffer.from(result.base64,'base64');
 assert.equal(result.mime,'audio/ogg');assert.equal(ogg.toString('ascii',0,4),'OggS');assert.ok(ogg.includes('OpusHead'));
 await assert.rejects(encodeVoice({mime:'audio/webm',buffer:Buffer.from('bad'),duration:1}));
});
test('PWA photo cache is session-only and previews are bounded',()=>{
 const js=readFileSync('public/private/private-v5.js','utf8');
 assert.match(js,/photoCache.clear\(\);fullPhotos.clear\(\)/);
 assert.match(js,/photoCache.size>60/);
 assert.match(js,/fullPhotos.size>4/);
 const api=readFileSync('api/telegram-chat-media.js','utf8');
 assert.match(api,/messageIds.length>6/);
 assert.ok(api.indexOf('await verifyTelegramClientOwner')<api.indexOf('if(previews){'));
});

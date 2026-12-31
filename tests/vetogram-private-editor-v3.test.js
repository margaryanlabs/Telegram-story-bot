import test from 'node:test';
import assert from 'node:assert/strict';
import {assertStorySlot,storyFailureCode,friendlyPublishError,publishWithBusinessFallback,businessStoryAudienceAllowed,assertBusinessStoryAudience,storyMatchesExactPrivacy,publishPhotoStory,ownerPublicStoryMode,applyOwnerPublicStoryMode} from '../lib/story-app-publisher.js';
import {voiceMetadata} from '../lib/vetogram-voice-meta.js';
import {readFileSync} from 'node:fs';
test('story preflight fails before upload when the account cannot post',async()=>{
 class CanSendStory{constructor(opts){this.peer=opts.peer;}}
 const Api={stories:{CanSendStory}},peer={self:true};
 const premium=Object.assign(Error('A premium account is required to execute this action'),{errorMessage:'PREMIUM_ACCOUNT_REQUIRED'});
 await assert.rejects(assertStorySlot({invoke:async()=>{throw premium;}},Api,peer),/premium account/);
 await assert.rejects(assertStorySlot({invoke:async()=>({countRemains:0})},Api,peer),/STORIES_TOO_MUCH/);
 assert.equal((await assertStorySlot({invoke:async request=>{assert.equal(request.peer,peer);return {countRemains:2};}},Api,peer)).countRemains,2);
 assert.equal(storyFailureCode(premium),'PREMIUM_ACCOUNT_REQUIRED');
 assert.match(friendlyPublishError(premium.message),/Premium/);
 const source=readFileSync('lib/story-app-publisher.js','utf8').split('export async function publishPhotoStoryUserSession')[1];
 assert.ok(source.indexOf('await assertStorySlot')<source.indexOf('await uploadStoryMedia'));
});
test('actual waveform decoded from packed bytes; missing waveform remains absent',()=>{
 const m={media:{document:{attributes:[{voice:true,duration:9,waveform:Buffer.from([0xff,0x03])}]}}};
 assert.deepEqual(voiceMetadata(m),{voiceDuration:9,voiceWaveform:[31,31,0]});
 assert.deepEqual(voiceMetadata({media:{document:{attributes:[{voice:true,duration:7}]}}}),{voiceDuration:7,voiceWaveform:[]});
 assert.deepEqual(voiceMetadata({}),{});
});
test('editor uses actual media preview, range trim and visible permission retry',()=>{
 const html=readFileSync('public/private/index.html','utf8');
 for(const id of ['story-preview-play','trim-start','trim-end','audience-panel','story-recheck','story-progress'])assert.match(html,new RegExp('id="'+id+'"'));
 const js=readFileSync('public/private/private-v5.js','utf8');
 assert.match(js,/setFilterThumbnails/);assert.match(js,/voiceWaveform/);assert.match(js,/voiceAudio\.play/);assert.match(js,/storyChecking/);
});

test('only definitive personal Premium denial before upload activates verified business publishing',async()=>{
  class CanSendStory{constructor(opts){this.peer=opts.peer;}}
  const personal=()=>assertStorySlot({invoke:async()=>{throw Object.assign(Error('premium account is required'),{errorMessage:'PREMIUM_ACCOUNT_REQUIRED'});}}, {stories:{CanSendStory}}, {});
  let calls=0;
  const receipt={id:23,transport:'mtproto',privacyVerified:true,verifiedAudience:'all'};
  const business=async()=>{calls++;return receipt;};
  assert.equal(await publishWithBusinessFallback({publishPersonal:personal,publishBusiness:business,businessVerified:true,audience:'all'}),receipt);
  assert.equal(calls,1);
  // Never broaden privacy, send twice, or activate on stale/unverified rights.
  for(const [audience,businessVerified] of [['standard',true],['contacts',false],['contacts','true']]){
    await assert.rejects(publishWithBusinessFallback({publishPersonal:personal,publishBusiness:business,businessVerified,audience}),/premium account/);
  }
  for(const error of [Error('PREMIUM_ACCOUNT_REQUIRED'),Error('STORY_PUBLISH_RESULT_UNCERTAIN'),Error('ETIMEDOUT'),Error('STORY_PRIVACY_MISMATCH')]){
    await assert.rejects(publishWithBusinessFallback({publishPersonal:async()=>{throw error;},publishBusiness:business,businessVerified:true,audience:'contacts'}),e=>e===error);
  }
  assert.equal(calls,1);
  assert.equal(await publishWithBusinessFallback({publishPersonal:async()=>receipt,publishBusiness:business,businessVerified:true,audience:'contacts'}),receipt);
  assert.equal(calls,1);
});
test('an explicit rejection by both Telegram routes is not a successful publish or an automatic retry',async()=>{
  class CanSendStory{}
  const personal=()=>assertStorySlot({invoke:async()=>{throw Error('PREMIUM_ACCOUNT_REQUIRED');}},{stories:{CanSendStory}},{});
  let businessCalls=0;
  await assert.rejects(publishWithBusinessFallback({publishPersonal:personal,publishBusiness:async()=>{businessCalls++;throw Error('PREMIUM_ACCOUNT_REQUIRED');},businessVerified:true,audience:'all'}),/STORY_BUSINESS_PREMIUM_REQUIRED/);
  assert.equal(businessCalls,1);
  assert.equal(storyFailureCode(Error('STORY_BUSINESS_PREMIUM_REQUIRED')),'STORY_BUSINESS_PREMIUM_REQUIRED');
  assert.match(friendlyPublishError('STORY_BUSINESS_PREMIUM_REQUIRED'),/бизнес-бота/);
});
test('business route checks live ownership and rights, exact receipt and audience before declaring success',()=>{
 const src=readFileSync('lib/story-app-publisher.js','utf8');
 const business=src.split('async function postPhotoStoryMtproto(')[1].split('async function verifyBusinessStoryAsOwner(')[0];
 assert.ok(business.indexOf('update.connection.rights?.manageStories!==true')<business.indexOf('uploadStoryMedia('));
 assert.ok(business.indexOf('BUSINESS_STORY_OWNER_OR_CONNECTION_MISMATCH')<business.indexOf('uploadStoryMedia('));
 assert.match(business,/item\?\.randomId\?\.toString\?\.\(\) === randomId\.toString\(\)/);
 assert.match(business,/verifyBusinessStoryAsOwner/);
 assert.match(business,/deleteBusinessStory/);
 assert.match(src,/await verifyTelegramClientOwner\(owner,String\(ownerId\)\)/);
 const app=readFileSync('api/miniapp.js','utf8'),bot=readFileSync('api/webhook-v7.js','utf8');
 assert.match(app,/businessPermissionVerified:true/);
 assert.match(app,/businessVerified:canPublishBusiness/);
 assert.match(bot,/businessVerified:canBusiness/);
 assert.match(app,/verificationSession:decrypted.session/);
 assert.match(bot,/verificationSession:session/);
});

test('production regression: a forced public story is never accepted as contacts-only',()=>{
 const expected=[{className:'InputPrivacyValueAllowContacts'}];
 const telegram={public:true,contacts:false,selectedContacts:false,closeFriends:false,privacy:[{className:'PrivacyValueAllowAll'}]};
 assert.equal(storyMatchesExactPrivacy(telegram,'contacts',expected),false);
 assert.equal(businessStoryAudienceAllowed('contacts',[],[]),false);
 assert.equal(businessStoryAudienceAllowed('all',[],[]),true);
});
test('restricted business fallback and direct business publisher are blocked before media or network',async()=>{
 class CanSendStory{}
 const personal=()=>assertStorySlot({invoke:async()=>{throw Error('PREMIUM_ACCOUNT_REQUIRED');}},{stories:{CanSendStory}},{});
 let businessCalls=0;
 for(const [audience,selected,excluded] of [['contacts',[],[]],['close',[],[]],['selected',['alice'],[]],['all',[],['alice']]]){
  assert.throws(()=>assertBusinessStoryAudience(audience,selected,excluded),/STORY_BUSINESS_PUBLIC_ONLY/);
  await assert.rejects(publishWithBusinessFallback({publishPersonal:personal,publishBusiness:async()=>{businessCalls++;},businessVerified:true,audience,selected,excluded}),/STORY_BUSINESS_PUBLIC_ONLY/);
  await assert.rejects(publishPhotoStory({token:'fixture',businessConnectionId:'fixture',audience,selected,excluded,imageBuffer:Buffer.alloc(0)}),/STORY_BUSINESS_PUBLIC_ONLY/);
 }
 assert.equal(businessCalls,0);
 assert.match(friendlyPublishError('STORY_BUSINESS_PUBLIC_ONLY'),/Файл не отправлен/);
});
test('public-only PWA exposes a clearly public submit action and does not send restricted rules to business',()=>{
 const js=readFileSync('public/private/private-v5.js','utf8');
 assert.match(js,/businessPublicOnly===true/);
 assert.match(js,/Опубликовать публично/);
 assert.match(js,/История будет публичной/);
 assert.match(js,/publicOnly\?'all'/);
 assert.match(js,/publicBusinessConfirmed:publicOnly/);
 assert.ok(js.indexOf('if(!confirm(')<js.indexOf("const upload=await request('miniapp',{action:'begin_story_video'"));
 const server=readFileSync('api/miniapp.js','utf8');
 assert.match(server,/businessPublicOnly:true/);
 assert.match(server,/body.privatePwa===true&&body.publicBusinessConfirmed===true&&businessStoryAudienceAllowed/);
 assert.match(server,/verificationSession:canPublishUserSession/);
 const bot=readFileSync('api/webhook-v7.js','utf8');
 assert.ok(bot.indexOf('assertBusinessStoryAudience(payload.audience,payload.selected,payload.excluded)')<bot.indexOf('imageBuffer:await downloadTelegramFile(token,image.fileId)'));
});
test('bot public opt-in changes only story selection and takes direct business route on a public send',()=>{
 const source=readFileSync('api/webhook-v7.js','utf8');
 const fn=source.slice(source.indexOf('function publicStorySettings('),source.indexOf('const PUBLIC_STORY_MODE_TEXT='));
 const optIn=new Function(fn+';return publicStorySettings;')();
 const prior={audience:'contacts',excluded:['alice'],selected:['bob'],protect:true,bc:'fixture',lastStory:'12',other:'keep'};
 const next=optIn(prior);
 assert.deepEqual(next,{...prior,audience:'all',selected:[],excluded:[],picking:'',pickerMessage:null});
 assert.deepEqual(prior.excluded,['alice']);
 assert.match(source,/command==='\/public'/);
 assert.match(source,/action==='pub:all'/);
 assert.match(source,/directPublicBusiness=canBusiness&&businessStoryAudienceAllowed/);
 const wrapper=readFileSync('api/webhook-v8.js','utf8');
 assert.match(wrapper,/resultPayload.publicStory===true/);
 assert.match(wrapper,/Измени аудиторию|измени аудиторию/);
});

test('standing public consent is scoped to exact configured authenticated owner IDs',()=>{
 const stale={audience:'contacts',selected:['bob'],excluded:['alice'],picking:'exclude',pickerMessage:5,protect:true,bc:'fixture',lastStory:'12',processing:true,history:[{id:'12'}]};
 assert.equal(ownerPublicStoryMode('123','123, 456;789'),true);
 assert.equal(ownerPublicStoryMode('12','123'),false);
 assert.equal(ownerPublicStoryMode('123',''),false);
 assert.equal(ownerPublicStoryMode('123/456','123/456'),false);
 assert.equal(applyOwnerPublicStoryMode(stale,'124','123'),stale);
 const effective=applyOwnerPublicStoryMode(stale,'123','123');
 assert.deepEqual(effective,{...stale,audience:'all',selected:[],excluded:[],picking:'',pickerMessage:null,ownerPublicStoryMode:true});
 assert.equal(businessStoryAudienceAllowed(effective.audience,effective.selected,effective.excluded),true);
 assert.deepEqual(stale.excluded,['alice']);
 assert.equal(stale.audience,'contacts');
});
test('bot and PWA normalize old audience inputs before attempting the verified business send',()=>{
 const bot=readFileSync('api/webhook-v7.js','utf8'),app=readFileSync('api/miniapp.js','utf8');
 const reader=bot.slice(bot.indexOf('async function getStoredSettings('),bot.indexOf('async function saveSettings('));
 assert.match(reader,/return applyOwnerPublicStoryMode/);
 assert.match(bot,/ownerPublicStoryMode\(chatId\)&&\(action.startsWith/);
 assert.match(bot,/directPublicBusiness=canBusiness&&businessStoryAudienceAllowed/);
 const options=app.slice(app.indexOf("if(action==='story_options'"),app.indexOf("if (action === 'begin_story_video')"));
 assert.ok(options.indexOf('if(ownerPublicStoryMode(chatId))')<options.indexOf('await preflightUserStory'));
 const send=app.slice(app.indexOf("} else if (action === 'publish_story')"));
 assert.ok(send.indexOf('settings=applyOwnerPublicStoryMode(settings,chatId)')<send.indexOf("if(settings.audience==='standard'"));
 assert.match(send,/directBusiness=canPublishBusiness&&[^;]+ownerPublicStoryMode\(chatId\)/);
 assert.match(app,/const chatId = user.id/);
});

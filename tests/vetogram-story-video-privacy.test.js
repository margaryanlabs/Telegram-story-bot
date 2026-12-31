import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import ffmpeg from '@ffmpeg-installer/ffmpeg';
import {prepareStoryVideo} from '../lib/story-video.js';
import {buildPrivacyRules,storyMatchesExactPrivacy} from '../lib/story-app-publisher.js';
const run=promisify(execFile);
class Rule{constructor(props={}){Object.assign(this,props);this.className=this.constructor.name;}}
class InputPrivacyValueAllowContacts extends Rule{}
class InputPrivacyValueDisallowUsers extends Rule{}
class InputUser extends Rule{}
class ResolveUsername extends Rule{}
class GetContacts extends Rule{}
const Api={InputPrivacyValueAllowContacts,InputPrivacyValueDisallowUsers,InputUser,contacts:{ResolveUsername,GetContacts}};
test('a missing exclusion cannot silently broaden the story audience',async()=>{
 const client={invoke:async()=>({users:[]})};
 await assert.rejects(buildPrivacyRules(client,Api,'contacts',[],['missing']),/исключённых/);
});
test('a changed username cannot be accepted as an excluded native-picker identity',async()=>{
 const client={invoke:async(req)=>req instanceof ResolveUsername?{users:[{id:999n,accessHash:1n}]}:{users:[]}};
 await assert.rejects(buildPrivacyRules(client,Api,'contacts',[],['id_123_alice']),/исключённых/);
});
test('a native picker contact with no username resolves by the exact account ID',async()=>{
 const client={invoke:async()=>({users:[{id:123n,accessHash:456n}]})};
 const result=await buildPrivacyRules(client,Api,'contacts',[],['id_123']);
 const [exception,base]=result.rules;
 assert.equal(exception.users[0].userId,123n);
 assert.equal(base.className,'InputPrivacyValueAllowContacts');
 const returned={contacts:true,privacy:[{className:'PrivacyValueDisallowUsers',users:[123n]},{className:'PrivacyValueAllowContacts'}]};
 assert.equal(storyMatchesExactPrivacy(returned,'contacts',result.rules),true);
 assert.equal(storyMatchesExactPrivacy({...returned,privacy:[returned.privacy[0]]},'contacts',result.rules),false);
 assert.equal(storyMatchesExactPrivacy({...returned,privacy:[{className:'PrivacyValueDisallowUsers',users:[999n]},returned.privacy[1]]},'contacts',result.rules),false);
 assert.equal(storyMatchesExactPrivacy({...returned,public:true},'contacts',result.rules),false);
 assert.equal(storyMatchesExactPrivacy({...returned,privacy:[...returned.privacy].reverse()},'contacts',result.rules),false);
});
test('real 720x1280 HEVC story retains AAC audio, preserves duration, is a valid MP4',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'vetogram-test-'));
 try{
  const src=join(dir,'source.mp4'),dst=join(dir,'story.mp4');
  await run(ffmpeg.path,['-loglevel','error','-f','lavfi','-i','testsrc2=size=480x640:rate=30','-f','lavfi','-i','sine=frequency=440','-t','1','-c:v','libx264','-c:a','aac','-y',src]);
  const result=await prepareStoryVideo(await readFile(src));
  assert.ok(result.duration>=1&&result.duration<1.1);assert.equal(result.width,720);assert.equal(result.height,1280);
  await writeFile(dst,result.buffer);
  const metadata=await run(ffmpeg.path,['-hide_banner','-i',dst]).catch(e=>e);
  assert.match(String(metadata.stderr),/Video: hevc.*720x1280/);
  assert.match(String(metadata.stderr),/Audio: aac/);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('public owner video uses one Bot API upload, checks owner and requires a receipt',async t=>{
 const {publishPhotoStory}=await import('../lib/story-app-publisher.js');
 const key='VETOGRAM_PUBLIC_STORY_OWNER_IDS',old=process.env[key];
 process.env[key]='123';
 const dir=await mkdtemp(join(tmpdir(),'story-route-'));
 t.after(async()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;await rm(dir,{recursive:true,force:true});});
 const src=join(dir,'source.mp4');
 await run(ffmpeg.path,['-loglevel','error','-f','lavfi','-i','color=size=320x480:rate=30','-t','1','-c:v','libx264','-y',src]);
 const args={token:'fixture',businessConnectionId:'connection',ownerId:'123',mediaType:'video',audience:'all',protect:true,imageBuffer:await readFile(src)};
 let owner=124,posts=0;
 t.mock.method(globalThis,'fetch',async(url,opts)=>{
   if(url.endsWith('/getBusinessConnection'))return Response.json({ok:true,result:{id:'connection',user:{id:owner},is_enabled:true,rights:{can_manage_stories:true}}});
   assert.ok(url.endsWith('/postStory'));posts++;
   assert.equal(opts.body.get('protect_content'),'true');
   assert.equal(opts.body.get('story').type,'video/mp4');
   assert.equal(JSON.parse(opts.body.get('content')).type,'video');
   return Response.json({ok:true,result:{chat:{id:123},id:posts===1?77:null}});
 });
 await assert.rejects(publishPhotoStory(args),/BUSINESS_CONNECTION_INVALID/);
 assert.equal(posts,0);
 owner=123;
 assert.deepEqual(await publishPhotoStory(args),{id:77,transport:'bot-api'});
 await assert.rejects(publishPhotoStory(args),/STORY_PUBLISH_RESULT_UNCERTAIN/);
 assert.equal(posts,2);
});

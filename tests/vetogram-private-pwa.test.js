import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {newPairing,createPairGrant,completePairing,verifyPrivateSession,privateRequestUser,sameOriginPrivateRequest,SESSION_COOKIE,PAIR_COOKIE,privateCookie,PAIR_LIFETIME} from '../lib/vetogram-private-auth.js';
import {normalizeVideoEdit,prepareStoryVideo} from '../lib/story-video.js';
import handler from '../api/private-session.js';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import ffmpeg from '@ffmpeg-installer/ffmpeg';
const token='test-private-auth-not-real', now=1_900_000_000;
const origin={'x-vetogram-private':'1',host:'vetogram.example',origin:'https://vetogram.example','sec-fetch-site':'same-origin'};
test('pair grant is scoped to browser challenge, account, expiry and signature',()=>{
 const a=newPairing(token,now),b=newPairing(token,now),grant=createPairGrant(a.challenge,{id:123},token,now);
 const result=completePairing(a.cookie,grant,token,now+1);
 assert.deepEqual(verifyPrivateSession(result.session,token,now+2),{id:123});
 assert.equal(completePairing(b.cookie,grant,token,now+1),null);
 assert.equal(completePairing('',grant,token,now+1),null);
 assert.equal(completePairing(a.cookie,grant,token,now+PAIR_LIFETIME+1),null);
 assert.equal(completePairing(a.cookie,grant+'x',token,now+1),null);
 assert.equal(verifyPrivateSession(result.session,'other-token',now+2),null);
 assert.equal(verifyPrivateSession(result.session,token,now+8*86400),null);
 assert.equal(createPairGrant('invalid',{id:123},token,now),null);
});
test('cookie authentication rejects CSRF, forged signed header, cross-origin and ambiguous cookies',()=>{
 const a=newPairing(token),g=createPairGrant(a.challenge,{id:456},token),s=completePairing(a.cookie,g,token).session;
 const req={method:'POST',headers:{...origin,cookie:SESSION_COOKIE+'='+s}};
 assert.deepEqual(privateRequestUser(req,token),{id:456});
 for(const changes of [{origin:'https://evil.example'},{'sec-fetch-site':'cross-site'},{'x-vetogram-private':'0'},{origin:undefined},{cookie:SESSION_COOKIE+'='+s+'; '+SESSION_COOKIE+'='+s},{'x-telegram-init-data':'fake'}])assert.equal(privateRequestUser({method:'POST',headers:{...req.headers,...changes}},token),null);
 assert.equal(sameOriginPrivateRequest({method:'GET',headers:{host:'vetogram.example','x-vetogram-private':'1'}}),true);
 assert.match(privateCookie(PAIR_COOKIE,'test',300),/Secure; HttpOnly; SameSite=Strict/);
});
test('standalone login endpoint clears pairing cookie and issues independent session, no raw credentials',async()=>{
 const prior=process.env.TELEGRAM_BOT_TOKEN;process.env.TELEGRAM_BOT_TOKEN=token;
 const invoke=async (method,body,headers={})=>{const result={headers:{}};const res={setHeader(k,v){result.headers[k]=v;},status(n){result.status=n;return this;},json(data){result.data=data;return this;}};await handler({method,body,headers:{...origin,...headers}},res);return result;};
 try{
  assert.equal((await invoke('GET',null)).status,401);
  const begin=await invoke('POST',{action:'begin'});assert.equal(begin.status,200);
  const pair=begin.headers['Set-Cookie'].split(';')[0], challenge=new URL(begin.data.botUrl).searchParams.get('start').slice(4);
  const grant=createPairGrant(challenge,{id:1234},token);
  assert.equal((await invoke('POST',{action:'complete',code:grant})).status,401);
  const login=await invoke('POST',{action:'complete',code:grant},{cookie:pair});assert.equal(login.status,200);
  assert.match(login.headers['Set-Cookie'][0],/Max-Age=0/);
  const cookie=login.headers['Set-Cookie'][1].split(';')[0];assert.deepEqual((await invoke('GET',null,{cookie})).data.user,{id:'1234'});
  assert.equal((await invoke('POST',{action:'logout'},{cookie,origin:'https://evil.example'})).status,403);
  assert.match((await invoke('POST',{action:'logout'},{cookie})).headers['Set-Cookie'][1],/Max-Age=0/);
 }finally{if(prior===undefined)delete process.env.TELEGRAM_BOT_TOKEN;else process.env.TELEGRAM_BOT_TOKEN=prior;}
});
test('video filter and trimming use a fixed allowlist with bounds',()=>{
 assert.deepEqual(normalizeVideoEdit({filter:'noir',start:5,end:12},90),{start:5,end:12,filter:'noir'});
 assert.throws(()=>normalizeVideoEdit({filter:'movie=secret'},20),/фильтр/);
 assert.throws(()=>normalizeVideoEdit({start:10,end:90},100),/отрезок/);
 assert.throws(()=>normalizeVideoEdit({start:-1,end:10},20),/отрезок/);
 assert.throws(()=>normalizeVideoEdit(null,61),/отрезок/);
});
test('real FFmpeg trim + monochrome filter with sound produces 720x1280 video',async()=>{
 const run=promisify(execFile),dir=await mkdtemp(join(tmpdir(),'veto-pwa-test-'));
 try{const src=join(dir,'src.mp4'),dst=join(dir,'dst.mp4');
 await run(ffmpeg.path,['-loglevel','error','-f','lavfi','-i','testsrc2=size=320x480:rate=30','-f','lavfi','-i','sine=frequency=440','-t','2','-c:v','libx264','-c:a','aac','-y',src]);
 const result=await prepareStoryVideo(await readFile(src),{filter:'noir',start:.5,end:1.7});
 assert.equal(result.width,720);assert.equal(result.height,1280);assert.ok(result.duration>1.1&&result.duration<1.3);
 await writeFile(dst,result.buffer);
 const probe=await run(ffmpeg.path,['-hide_banner','-i',dst]).catch(e=>e);assert.match(probe.stderr,/Video: hevc.*720x1280/);assert.match(probe.stderr,/Audio: aac/);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('standalone install manifest and cache contain no private API, demo or AI',()=>{
 const manifest=JSON.parse(readFileSync('public/private/manifest.webmanifest','utf8'));
 assert.equal(manifest.display,'standalone');assert.equal(manifest.scope,'/private/');
 const shell=readFileSync('public/private/sw.js','utf8');assert.doesNotMatch(shell,/[\x27"]\/api\//);
 const html=readFileSync('public/private/index.html','utf8');assert.doesNotMatch(html,/cdn.tailwindcss|lucide.min.js|Тест перехвата|Студия Про|VETO AI|Александр Волков/);
 assert.match(html,/composer-preview-video/);
});

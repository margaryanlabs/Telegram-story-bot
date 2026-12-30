import crypto from 'node:crypto';
import {validateTelegramMiniApp} from './telegram-miniapp-auth.js';

export const PAIR_COOKIE='__Host-vetogram-pair';
export const SESSION_COOKIE='__Host-vetogram-private';
export const PAIR_LIFETIME=300;
export const SESSION_LIFETIME=7*86400;
const pattern=/^[A-Za-z0-9_-]{43}$/;
const validId=id=>/^\d{1,16}$/.test(String(id))&&Number.isSafeInteger(Number(id))&&Number(id)>0;
const stamp=()=>Math.floor(Date.now()/1000);
const random=()=>crypto.randomBytes(32).toString('base64url');
const sign=(type,body,token)=>crypto.createHmac('sha256',token).update('vetogram-private-v1:'+type+':'+body).digest('base64url');
function issue(type,payload,token){
 if(!token)throw Error('Telegram not configured');
 const body=Buffer.from(JSON.stringify(payload)).toString('base64url');
 return body+'.'+sign(type,body,token);
}
function verify(type,value,token,now=stamp()){
 if(!token||typeof value!=='string'||value.length>1500)return null;
 const [body,mac,extra]=value.split('.');
 if(!body||!mac||extra!==undefined||!pattern.test(mac))return null;
 const expected=sign(type,body,token);
 if(!crypto.timingSafeEqual(Buffer.from(mac),Buffer.from(expected)))return null;
 try{const p=JSON.parse(Buffer.from(body,'base64url').toString());return Number.isSafeInteger(p.exp)&&p.exp>now?p:null;}catch{return null;}
}
export function cookieValue(req,name){
 const header=String(req.headers?.cookie||'');
 const matches=header.split(';').map(s=>s.trim()).filter(s=>s.startsWith(name+'='));
 return matches.length===1?matches[0].slice(name.length+1):'';
}
export function privateCookie(name,value,maxAge){
 return name+'='+value+'; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age='+maxAge;
}
// Browser-only cookie endpoints never accept cross-site or cross-origin requests.
// Mini App's existing signed header remains unchanged and takes precedence.
export function sameOriginPrivateRequest(req){
 const h=req.headers||{};
 if(h['x-vetogram-private']!=='1')return false;
 if(h['sec-fetch-site']&&h['sec-fetch-site']!=='same-origin')return false;
 if(h.origin){try{const origin=new URL(h.origin);if(origin.protocol!=='https:'||origin.host!==String(h.host||''))return false;}catch{return false;}}
 else if(!['GET','HEAD'].includes(req.method))return false;
 return true;
}
export function newPairing(token,now=stamp()){
 const challenge=random();
 return {challenge,cookie:issue('pair',{challenge,exp:now+PAIR_LIFETIME},token)};
}
export function createPairGrant(challenge,user,token,now=stamp()){
 if(!pattern.test(challenge)||!validId(user?.id))return null;
 // Never expose Telegram credentials or private profile information in the grant.
 const id=String(user.id);
 return issue('grant',{challenge,id,exp:now+PAIR_LIFETIME},token);
}
export function completePairing(pairCookie,grant,token,now=stamp()){
 const p=verify('pair',pairCookie,token,now),g=verify('grant',grant,token,now);
 if(!p||!g||!pattern.test(p.challenge)||p.challenge!==g.challenge||!validId(g.id))return null;
 return {session:issue('session',{id:g.id,sid:random(),exp:now+SESSION_LIFETIME},token),id:g.id};
}
export function verifyPrivateSession(cookie,token,now=stamp()){
 const p=verify('session',cookie,token,now);
 return p&&validId(p.id)&&pattern.test(p.sid)?{id:Number(p.id)}:null;
}
export function privateRequestUser(req,token,legacy=validateTelegramMiniApp){
 const initData=String(req.headers?.['x-telegram-init-data']||'');
 if(initData)return legacy(initData,token);
 if(!sameOriginPrivateRequest(req))return null;
 return verifyPrivateSession(cookieValue(req,SESSION_COOKIE),token);
}

import {PAIR_COOKIE,SESSION_COOKIE,PAIR_LIFETIME,SESSION_LIFETIME,newPairing,completePairing,privateCookie,cookieValue,privateRequestUser,sameOriginPrivateRequest} from '../lib/vetogram-private-auth.js';
export default async function handler(req,res){
 res.setHeader('Cache-Control','private, no-store, max-age=0');
 res.setHeader('Referrer-Policy','no-referrer');
 res.setHeader('X-Content-Type-Options','nosniff');
 const token=process.env.TELEGRAM_BOT_TOKEN;
 if(!token)return res.status(503).json({ok:false,error:'Telegram не настроен'});
 if(req.method==='GET'){
  const owner=privateRequestUser(req,token);
  return res.status(owner?200:401).json(owner?{ok:true,user:{id:String(owner.id)}}:{ok:false,error:'Войди через VETOGRAM'});
 }
 if(req.method!=='POST'||!sameOriginPrivateRequest(req))return res.status(403).json({ok:false,error:'Недействительный запрос'});
 let body;try{body=typeof req.body==='string'?JSON.parse(req.body):req.body||{};}catch{return res.status(400).json({ok:false,error:'Неверный запрос'});}
 switch(body.action){
 case 'begin':{
  const pair=newPairing(token);
  res.setHeader('Set-Cookie',privateCookie(PAIR_COOKIE,pair.cookie,PAIR_LIFETIME));
  return res.status(200).json({ok:true,botUrl:'https://t.me/Vetotg_bot?start=pwa_'+pair.challenge,expiresIn:PAIR_LIFETIME});
 }
 case 'complete':{
  const completed=completePairing(cookieValue(req,PAIR_COOKIE),String(body.code||'').trim(),token);
  if(!completed)return res.status(401).json({ok:false,error:'Код недействителен или истёк. Получи новый код в боте.'});
  res.setHeader('Set-Cookie',[privateCookie(PAIR_COOKIE,'',0),privateCookie(SESSION_COOKIE,completed.session,SESSION_LIFETIME)]);
  return res.status(200).json({ok:true,user:{id:completed.id}});
 }
 case 'logout':
  res.setHeader('Set-Cookie',[privateCookie(PAIR_COOKIE,'',0),privateCookie(SESSION_COOKIE,'',0)]);
  return res.status(200).json({ok:true});
 default:return res.status(400).json({ok:false,error:'Неизвестное действие'});
 }
}

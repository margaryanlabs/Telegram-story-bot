import crypto from 'node:crypto';
import {S3Client,PutObjectCommand,GetObjectCommand,DeleteObjectCommand,ListObjectsV2Command} from '@aws-sdk/client-s3';
import {MAX_STORY_VIDEO_SOURCE_BYTES} from './story-video.js';
const BUCKET='veto-private-media';
const CHUNK=2*1024*1024;
const TTL=15*60*1000;
const config=()=>({endpoint:process.env.AWS_ENDPOINT_URL_S3,region:process.env.AWS_REGION||'eu-central-1',forcePathStyle:true,credentials:{accessKeyId:process.env.AWS_ACCESS_KEY_ID,secretAccessKey:process.env.AWS_SECRET_ACCESS_KEY},requestChecksumCalculation:'WHEN_REQUIRED'});
function s3(){const c=config();if(!/^https:\/\/br-[a-z0-9-]+\.storage\.[a-z0-9.-]+\.neon\.tech$/.test(c.endpoint||'')||!c.credentials.accessKeyId||!c.credentials.secretAccessKey)throw Error('Хранилище видео недоступно. Отправь видео в личный чат @Vetotg_bot.');return new S3Client(c);}
function mac(payload,token){return crypto.createHmac('sha256',token).update('story-video:'+payload).digest('base64url');}
function ticket(owner,size,token){if(!/^\d{1,20}$/.test(String(owner))||!Number.isSafeInteger(size)||size<1||size>MAX_STORY_VIDEO_SOURCE_BYTES)throw Error('Исходное видео для подготовки — до 100 МБ. Итоговый файл Telegram — до 30 МБ.');const data=Buffer.from(JSON.stringify({owner:String(owner),size,id:crypto.randomUUID(),exp:Date.now()+TTL})).toString('base64url');return data+'.'+mac(data,token);}
function verify(value,owner,token){const [data,signature,...rest]=String(value||'').split('.');if(!data||!signature||rest.length)throw Error('Недействительная загрузка видео');const expect=mac(data,token);if(signature.length!==expect.length||!crypto.timingSafeEqual(Buffer.from(signature),Buffer.from(expect)))throw Error('Недействительная загрузка видео');const v=JSON.parse(Buffer.from(data,'base64url').toString());if(v.owner!==String(owner)||v.exp<Date.now()||!Number.isSafeInteger(v.size)||v.size<1||v.size>MAX_STORY_VIDEO_SOURCE_BYTES||!/^[-a-f0-9]{36}$/.test(v.id))throw Error('Срок загрузки истёк. Выбери видео снова.');return v;}
const key=(v,i)=>'story-video/'+v.owner+'/'+v.id+'/'+i;
const count=v=>Math.ceil(v.size/CHUNK);
async function cleanup(client,v){await Promise.allSettled(Array.from({length:count(v)},(_,i)=>client.send(new DeleteObjectCommand({Bucket:BUCKET,Key:key(v,i)}))));}
export async function beginStoryVideoUpload(owner,size,token){
 const uploadTicket=ticket(owner,size,token),client=s3();
 // Remove abandoned temporary objects only within this authenticated owner's prefix.
 try{const page=await client.send(new ListObjectsV2Command({Bucket:BUCKET,Prefix:'story-video/'+owner+'/',MaxKeys:1000}));await Promise.allSettled((page.Contents||[]).filter(x=>x.Key&&x.LastModified&&Date.now()-new Date(x.LastModified).getTime()>TTL).map(x=>client.send(new DeleteObjectCommand({Bucket:BUCKET,Key:x.Key}))));}catch{}
 return {uploadTicket,chunkSize:CHUNK};
}
export async function storeStoryVideoChunk(owner,token,body){
 const v=verify(body.uploadTicket,owner,token),i=Number(body.index),encoded=String(body.chunk||'');
 if(!Number.isSafeInteger(i)||i<0||i>=count(v)||!(/^[A-Za-z0-9+/=]+$/.test(encoded)))throw Error('Неверная часть видео');
 const bytes=Buffer.from(encoded,'base64'),expected=Math.min(CHUNK,v.size-i*CHUNK);
 if(bytes.length!==expected)throw Error('Не удалось загрузить видео полностью');
 await s3().send(new PutObjectCommand({Bucket:BUCKET,Key:key(v,i),Body:bytes,ContentType:'application/octet-stream'}));
}
export async function cancelStoryVideoUpload(owner,token,value){const v=verify(value,owner,token);await cleanup(s3(),v);}
export async function readStoryVideoUpload(owner,token,value){
 const v=verify(value,owner,token),client=s3();
 try{const parts=new Array(count(v));for(let start=0;start<parts.length;start+=4)await Promise.all(Array.from({length:Math.min(4,parts.length-start)},async(_,offset)=>{const i=start+offset,r=await client.send(new GetObjectCommand({Bucket:BUCKET,Key:key(v,i)}));const part=Buffer.from(await r.Body.transformToByteArray());if(part.length!==Math.min(CHUNK,v.size-i*CHUNK))throw Error('Видео загружено не полностью');parts[i]=part;}));return Buffer.concat(parts,v.size);}
 finally{await cleanup(client,v);}
}

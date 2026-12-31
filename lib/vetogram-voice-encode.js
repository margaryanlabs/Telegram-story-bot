import {spawn} from 'node:child_process';
import ffmpeg from '@ffmpeg-installer/ffmpeg';

// Accept only recorded audio containers, never URLs or playlists.
export async function encodeVoice(data){
 const format={'audio/webm':'matroska','audio/mp4':'mov','audio/ogg':'ogg'}[data.mime];
 const invalid=()=>Object.assign(Error('Не удалось обработать голосовое. Запиши его ещё раз.'),{status:400});
 if(!format||!data.buffer?.length||data.buffer.length>2097152||!(data.duration>0&&data.duration<=70))throw invalid();
 const bytes=await new Promise((resolve,reject)=>{
  const child=spawn(ffmpeg.path,['-nostdin','-v','error','-protocol_whitelist','pipe','-f',format,'-i','pipe:0','-map','0:a:0','-vn','-ac','1','-ar','48000','-c:a','libopus','-application','voip','-b:a','32k','-t','70','-f','ogg','pipe:1'],{timeout:15000,stdio:['pipe','pipe','ignore']});
  const chunks=[];let size=0;
  child.on('error',()=>reject(invalid()));
  child.stdout.on('data',chunk=>{size+=chunk.length;if(size>1048576)child.kill();else chunks.push(chunk);});
  child.stdin.on('error',()=>{});
  child.on('close',code=>code===0&&size>150&&size<=1048576?resolve(Buffer.concat(chunks)):reject(invalid()));
  child.stdin.end(data.buffer);
 });
 if(bytes.toString('ascii',0,4)!=='OggS'||!bytes.includes('OpusHead'))throw invalid();
 return {mime:'audio/ogg',name:'voice.ogg',base64:bytes.toString('base64'),duration:data.duration};
}

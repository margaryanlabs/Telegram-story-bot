import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import ffmpeg from '@ffmpeg-installer/ffmpeg';

const run=promisify(execFile);
export const MAX_STORY_VIDEO_BYTES=30*1024*1024;
export const MAX_STORY_VIDEO_SOURCE_BYTES=100*1024*1024;
export const STORY_VIDEO_WIDTH=720;
export const STORY_VIDEO_HEIGHT=1280;

export const STORY_FILTERS=Object.freeze({
  original:'', silver:'hue=s=0,eq=contrast=0.94:brightness=0.06',
  leica:'hue=s=0,eq=contrast=1.14', noir:'hue=s=0,eq=contrast=1.36:brightness=-0.07',
  film:'eq=contrast=1.04:brightness=0.025:saturation=0.22'
});
export function normalizeVideoEdit(edit,seconds){
  const input=edit??{};
  const filter=input.filter??'original';
  if(!Object.hasOwn(STORY_FILTERS,filter))throw Error('Неподдерживаемый фильтр видео.');
  const start=input.start==null?0:Number(input.start);
  const end=input.end==null?seconds:Number(input.end);
  if(!Number.isFinite(start)||!Number.isFinite(end)||start<0||end>seconds+0.25||Math.min(end,seconds)-start<0.5||end-start>60.001)
    throw Error('Выбери отрезок видео от 0,5 до 60 секунд.');
  return {start,end:Math.min(end,seconds),filter};
}
export async function prepareStoryVideo(buffer,edit) {
  if (!Buffer.isBuffer(buffer)||!buffer.length||buffer.length>MAX_STORY_VIDEO_SOURCE_BYTES)
    throw Error('Исходный файл превышает технический предел подготовки 100 МБ. Выбери MP4 до 100 МБ.');
  const dir=await mkdtemp(join(tmpdir(),'vetogram-story-'));
  const input=join(dir,'source.mp4'), output=join(dir,'story.mp4');
  try {
    await writeFile(input,buffer,{mode:0o600});
    let info='';
    try { await run(ffmpeg.path,['-hide_banner','-i',input],{timeout:12000}); }
    catch(error){ info=String(error.stderr||''); }
    const duration=info.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    const seconds=duration?Number(duration[1])*3600+Number(duration[2])*60+Number(duration[3]):0;
    if(!seconds||!info.includes('Video:'))
      throw Error('Для Stories Telegram требуется видео продолжительностью до 60 секунд.');
    const options=normalizeVideoEdit(edit,seconds);
    const fps=30;
    // Fit the entire frame into a 9:16 canvas; retain the original sound.
    await run(ffmpeg.path,[
      '-hide_banner','-loglevel','error','-y','-ss',String(options.start),'-i',input,'-t',String(options.end-options.start),
      '-map','0:v:0','-map','0:a:0?',
      '-vf',String.raw`scale=w=trunc(iw*min(720/iw\,1280/ih)/2)*2:h=trunc(ih*min(720/iw\,1280/ih)/2)*2,pad=720:1280:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=30`+(STORY_FILTERS[options.filter]?','+STORY_FILTERS[options.filter]:''),
      '-c:v','libx265','-preset','ultrafast','-crf','23','-maxrate','3500k','-bufsize','7000k',
      '-pix_fmt','yuv420p','-tag:v','hvc1','-x265-params','keyint=30:min-keyint=30:scenecut=0:pools=2',
      '-g',String(fps),'-c:a','aac','-b:a','128k','-movflags','+faststart',output
    ],{timeout:170000,maxBuffer:2*1024*1024});
    const prepared=await readFile(output);
    if(!prepared.length||prepared.length>MAX_STORY_VIDEO_BYTES)
      throw Error('Готовое видео превышает ограничение Telegram 30 МБ.');
    return {buffer:prepared,duration:options.end-options.start,width:720,height:1280};
  } catch(error) {
    if(error.code||error.killed)throw Error('Не удалось подготовить видео для Telegram. Попробуй MP4 до 60 секунд.');
    throw error;
  } finally { await rm(dir,{recursive:true,force:true}); }
}

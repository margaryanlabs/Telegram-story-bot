// Telegram packs voice waveform samples as consecutive little-endian 5-bit values.
export function voiceMetadata(message){
 const attr=(message?.media?.document?.attributes||[]).find(a=>a?.voice===true);
 if(!attr)return {};
 const duration=Number(attr.duration);
 const bytes=attr.waveform instanceof Uint8Array?attr.waveform:null;
 let waveform=[];
 if(bytes&&bytes.length<=1024){
  const length=Math.floor(bytes.length*8/5);
  for(let i=0;i<length;i++){const bit=i*5,j=bit>>3;waveform.push(((bytes[j]|((bytes[j+1]||0)<<8))>>(bit&7))&31);}
  if(waveform.length>48){const bin=waveform;waveform=Array.from({length:48},(_,i)=>Math.max(...bin.slice(Math.floor(i*bin.length/48),Math.floor((i+1)*bin.length/48))));}
 }
 return {voiceDuration:Number.isFinite(duration)&&duration>0?duration:null,voiceWaveform:waveform};
}

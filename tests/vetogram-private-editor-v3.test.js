import test from 'node:test';
import assert from 'node:assert/strict';
import {assertStorySlot,storyFailureCode,friendlyPublishError} from '../lib/story-app-publisher.js';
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
 const js=readFileSync('public/private/private-v3.js','utf8');
 assert.match(js,/setFilterThumbnails/);assert.match(js,/voiceWaveform/);assert.match(js,/voiceAudio\.play/);assert.match(js,/storyChecking/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasRecordedSpeakerTurns } from '../../src/lib/server/workers/transcribe';
const segment = { start_ms: 145000, end_ms: 146000, text:'שלום',speaker:'Maya',confidence:null,language:'he' };
test('completed recording-timed turns are preferred; legacy, partial and malformed snapshots are not',()=>{
 const valid = {provider:'skribby',timing:'recording' as const,final:true,segments:[segment]};
 assert.equal(hasRecordedSpeakerTurns(valid),true);
 for(const invalid of [null,{...valid,final:false},{...valid,timing:undefined},{...valid,segments:[]},
 {...valid,segments:[{...segment,end_ms:NaN}]},{...valid,provider:'other'}]) {
  assert.equal(hasRecordedSpeakerTurns(invalid),false);
 }
});

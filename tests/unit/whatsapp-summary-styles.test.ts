import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fullWhatsappPoints, styledWhatsappSummary, type WhatsappPartsState } from '../../src/lib/server/whatsapp-summary-message';
import { whatsappSummaryStyle } from '../../src/lib/whatsapp-summary-style';
import { sendWhatsappPart } from '../../src/lib/server/whatsapp-parts';
const sessionId = '01M5DWAAYEX14Y2HSEKEN22A9K';
test('default is points; all points and long details survive without clipping or deduplication', () => {
  assert.equal(whatsappSummaryStyle(undefined), 'points');
  const points = ['ראשון', 'שני', 'שלישי', 'רביעי', 'רביעי', 'מילה '.repeat(200).trim(), 'סוף'];
  const messages = styledWhatsappSummary({title:'תכנון',keyPoints:points,sessionId,style:'points'});
  assert.ok(messages.length > 2);
  assert.deepEqual(messages.flatMap(m=>m.variables.slice(1)), fullWhatsappPoints(points));
  assert.equal(messages.flatMap(m=>m.variables.slice(1)).join(' '), points.join(' '));
  for (const m of messages) {
    assert.equal(m.urlButtonSuffix, sessionId);
    assert.ok(m.variables.join('').length + 170 < 1024);
    assert.ok(!m.variables.join('').includes('…'));
  }
});
test('styles choose the matching approved templates and brief has no fake points', () => {
  for (const style of ['points','personal','brief'] as const) {
    const messages=styledWhatsappSummary({title:'תכנון',keyPoints:['א','ב'],sessionId,style});
    assert.equal(messages[0].template, `meeting_summary_styled_${style}_${style === 'brief' ? 1 : 2}`);
    assert.equal(messages[0].variables.length, style === 'brief' ? 1 : 3);
  }
});
test('accepted parts checkpoint; failed part retries alone; replay cannot repeat earlier parts', async () => {
  let state: WhatsappPartsState = {messages:styledWhatsappSummary({title:'תכנון',keyPoints:['א','ב','ג','ד'],sessionId,style:'points'}),sentIds:[]};
  const sent: number[]=[];const queued: (number|null)[]=[];let complete=0;let fail=false;
  const run=(expectedIndex:number)=>sendWhatsappPart({state,expectedIndex,
    send:async (_,index)=>{if(fail)throw Error('transient');sent.push(index);return `id${index}`;},
    checkpoint:async(next,index)=>{state=next;queued.push(index);},complete:async()=>{complete++;}});
  await run(0);assert.equal(complete,0);assert.deepEqual(queued,[1]);
  await run(0);assert.deepEqual(sent,[0]);
  fail=true;await assert.rejects(run(1));assert.deepEqual(state.sentIds,['id0']);
  fail=false;await run(1);assert.deepEqual(sent,[0,1]);assert.equal(complete,1);
  await run(1);assert.deepEqual(sent,[0,1]);assert.equal(complete,2);
  assert.deepEqual(queued,[1,null]);
});

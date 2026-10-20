import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alignQualityTranscript, excludeSilentSegments, type AsrSegment } from '../../src/lib/server/adapters/asr';
const seg=(text:string,start:number,end:number,speaker:string|null=null):AsrSegment=>({text,start_ms:start,end_ms:end,speaker_label:speaker,confidence:null});
test('quality words keep measured timing and recording-wide speaker labels',()=>{
 const quality=[seg('דנה תכין סקיצה עד יום חמישי.',0,9000),seg('יוסי יבדוק את הטופס ביום ראשון.',9000,18000)];
 const reference=[seg('דנה תכין סקיצה עד יום חמישי',2000,6000,'S1'),seg('יוסי יבדוק את הטופס ביום ראשון',11000,15000,'S2')];
 const out=alignQualityTranscript(quality,reference);
 assert.deepEqual(out.map(x=>[x.text,x.start_ms,x.end_ms,x.speaker_label,x.approximate_timing]),[[quality[0].text,2000,6000,'S1',false],[quality[1].text,11000,15000,'S2',false]]);
});
test('one sentence spanning two speakers is not attributed to either person',()=>{
 const out=alignQualityTranscript([seg('דנה תכין סקיצה ויוסי יבדוק טופס פנייה.',0,10000)],[seg('דנה תכין סקיצה',1000,4000,'S1'),seg('יוסי יבדוק טופס פנייה',4500,8000,'S2')]);
 assert.equal(out[0].speaker_label,null); assert.equal(out[0].approximate_timing,false);
});
test('a repeated sentence uses the nearby occurrence instead of spanning both',()=>{
 const out=alignQualityTranscript([seg('התקציב שאושר הוא חמשת אלפים שקל',35000,40000)],[seg('התקציב שאושר הוא חמשת אלפים שקל',1000,5000,'S1'),seg('התקציב שאושר הוא חמשת אלפים שקל',36000,39000,'S2')]);
 assert.equal(out[0].start_ms,36000);assert.equal(out[0].end_ms,39000);assert.equal(out[0].speaker_label,'S2');
});
test('a mismatched reference never overwrites quality words or invents a speaker',()=>{
 const source=seg('לא התקבלה החלטה לגבי תשלומים',10000,15000);
 const out=alignQualityTranscript([source],[seg('הוחלט לבנות אתר בעברית',10000,15000,'S1')]);
 assert.equal(out[0].text,source.text);assert.equal(out[0].speaker_label,null);assert.equal(out[0].approximate_timing,true);
});
test('estimated timing inside a silence does not delete real text',()=>{
 const source={...seg('התקציב הוא חמשת אלפים שקל',5000,6000),approximate_timing:true};
 assert.equal(excludeSilentSegments([source],[{start_ms:0,end_ms:10000}]).length,1);
 assert.equal(excludeSilentSegments([{...source,approximate_timing:false}],[{start_ms:0,end_ms:10000}]).length,0);
});

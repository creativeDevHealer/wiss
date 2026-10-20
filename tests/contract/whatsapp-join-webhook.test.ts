import './env/whatsapp-join-webhook';
import {POST_whatsappInbound} from '../../src/lib/server/api/webhooks';
import {hmacHex,decryptSecret} from '../../src/lib/server/crypto';
import {test} from 'node:test';import assert from 'node:assert/strict';import type {Pool} from 'pg';

async function webhook(options:{phoneId?:string;stamp?:number;signature?:string;messageId?:string}={}) {
  const payload={entry:[{changes:[{value:{metadata:{phone_number_id:options.phoneId??'test-phone-id'},messages:[{id:options.messageId??'wamid.test-join',from:'19995550123',timestamp:String(options.stamp??Math.floor(Date.now()/1000)),type:'text',text:{body:'https://meet.google.com/abc-defg-hij'}}]}}]}]};
  const raw=JSON.stringify(payload);
  return POST_whatsappInbound(new Request('https://wiss.example/api/v1/webhooks/whatsapp',{method:'POST',body:raw,headers:{'x-hub-signature-256':options.signature??`sha256=${hmacHex('test-wa-secret',raw)}`}}));
}
async function database(run:(calls:{sql:string;params:readonly unknown[]}[])=>Promise<void>) {
  const pools=(globalThis as unknown as {__wissPools:{api:Pool|null;service:Pool|null}}).__wissPools;
  const previous={...pools};const calls:{sql:string;params:readonly unknown[]}[]=[];let inserted=false;
  pools.service={connect:async()=>({query:async(sql:string,params:readonly unknown[]=[])=>{
    if(/^(begin|commit|rollback)/i.test(sql))return {rows:[],rowCount:0};
    calls.push({sql,params});
    if(sql.startsWith('insert into app.webhook_events')){if(inserted)return {rows:[],rowCount:0};inserted=true;return {rows:[{id:'event-1'}],rowCount:1};}
    if(sql.startsWith('insert into jobs.queue'))return {rows:[{id:1}],rowCount:1};
    throw new Error('Unexpected database query');
  },release(){}})} as unknown as Pool;
  try{await run(calls);}finally{Object.assign(pools,previous);}
}
test('invalid signatures, stale messages and another business number never enqueue a bot',async()=>{
  await database(async calls=>{
    assert.equal((await webhook({signature:'sha256=bad'})).status,401);
    assert.equal((await webhook({stamp:Math.floor(Date.now()/1000)-600})).status,200);
    assert.equal((await webhook({phoneId:'another-phone-id'})).status,200);
    assert.equal(calls.length,0);
  });
});
test('fresh commands are encrypted and a repeated Meta event is queued only once',async()=>{
  await database(async calls=>{
    assert.equal((await webhook()).status,200);
    assert.equal((await webhook()).status,200);
    assert.equal(calls.filter(c=>c.sql.startsWith('insert into jobs.queue')).length,1);
    const event=calls.find(c=>c.sql.startsWith('insert into app.webhook_events'))!;
    const payload=JSON.parse(event.params[4] as string);
    assert.equal(payload.kind,'join_command');
    assert.equal(JSON.stringify(payload).includes('19995550123'),false);
    assert.equal(JSON.stringify(payload).includes('meet.google.com'),false);
    const clear=JSON.parse(decryptSecret(Buffer.from(payload.command_enc,'base64'))!);
    assert.equal(clear.phone,'+19995550123');assert.equal(clear.body,'https://meet.google.com/abc-defg-hij');
  });
});

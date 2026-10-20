/** Explicit opt-in; all fixtures and the migration roll back. No message is sent. */
import pg from 'pg';
import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {hold,botCaptureBudget,readQuota} from '../../src/lib/server/quota';
import {processWhatsappJoinCommand} from '../../src/lib/server/whatsapp-join';
import {newToken} from '../../src/lib/server/crypto';
import {RECORDING_CONSENT_VERSION} from '../../src/lib/recording-consent';
import type {Db} from '../../src/lib/server/db';

if(process.env.WISS_RUN_ROLLBACK_TEST !== '1') throw new Error('Set WISS_RUN_ROLLBACK_TEST=1 explicitly');
const client=new pg.Client({connectionString:process.env.DATABASE_URL_WORKER||process.env.DATABASE_URL,
  ssl:process.env.DATABASE_CA_CERT ? {ca:process.env.DATABASE_CA_CERT,rejectUnauthorized:true}:undefined});
await client.connect();
// hold() can schedule auto-recharge on its separate connection. Test tenants
// have no billing profile; stub only that separate pool to avoid the migration
// transaction's DDL lock waiting on itself. All quota/identity SQL uses real DB.
const pools = (globalThis as unknown as {__wissPools:{api:pg.Pool|null;service:pg.Pool|null}}).__wissPools;
const previousPools = {...pools};
pools.service = {connect:async()=>({query:async(sql:string)=>{
  if(!/^(begin|commit|rollback)/i.test(sql) && !sql.includes('from app.billing_profiles')) throw new Error('Unexpected side-effect query');
  return {rows:[],rowCount:0};
},release(){}})} as unknown as pg.Pool;

const db:Db={query:async(q,p)=>{const r=await client.query(q,p as unknown[]);return {rows:r.rows,rowCount:r.rowCount??0};},
  one:async(q,p)=>{const r=await client.query(q,p as unknown[]);if(r.rows.length!==1)throw new Error('Expected one row');return r.rows[0];},
  maybe:async(q,p)=>(await client.query(q,p as unknown[])).rows[0]??null};
let checks=0;
try {
 await client.query('begin');
 const installed = await client.query("select to_regclass('app.whatsapp_join_bindings') is not null as installed");
 if (!installed.rows[0].installed) await client.query(await readFile(new URL('../../supabase/migrations/20261020222529_whatsapp_meeting_join_and_capture_budget.sql',import.meta.url),'utf8'));
 const actors=[];
 for(let i=0;i<2;i++) {
  const user=await db.one<{id:string}>(`insert into app.users(email,display_name,email_verified_at,recording_consent_accepted_at,recording_consent_version)
    values($1,'Wiss rollback test',now(),now(),$2) returning id`,[`wiss-rollback-${Date.now()}-${i}@example.invalid`,RECORDING_CONSENT_VERSION]);
  const ws=await db.one<{id:string}>("insert into app.workspaces(name,owner_user_id,plan_code) values('Rollback only',$1,'trial') returning id",[user.id]);
  await db.query("insert into app.memberships(user_id,workspace_id,role,accepted_at) values($1,$2,'admin',now())",[user.id,ws.id]);
  actors.push({u:user.id,w:ws.id});
 }
 const a=actors[0],b=actors[1];
 const phone='+19995550123';
 const issue=async(u:string,w:string)=>{const token=newToken();await db.query("insert into app.whatsapp_join_challenges(token_hash,user_id,workspace_id,expires_at) values($1,$2,$3,now()+interval '10 minutes')",[token.hash,u,w]);return token.token;};
 const c=await issue(a.u,a.w);
 assert.match((await processWhatsappJoinCommand(db,'test',phone,`WISS CONNECT ${c}`)).reply,/חובר/);checks++;
 assert.match((await processWhatsappJoinCommand(db,'test',phone,`WISS CONNECT ${c}`)).reply,/פג תוקף/);checks++;
 const other=await issue(b.u,b.w);
 assert.match((await processWhatsappJoinCommand(db,'test',phone,`WISS CONNECT ${other}`)).reply,/חשבון Wiss אחר/);checks++;
 const first=await processWhatsappJoinCommand(db,'test',phone,'https://meet.google.com/abc-defg-hij');
 assert.ok('session_id' in first && first.session_id);checks++;
 const duplicate=await processWhatsappJoinCommand(db,'test',phone,'https://meet.google.com/abc-defg-hij');
 assert.equal('session_id' in duplicate ? duplicate.session_id:null,'session_id' in first?first.session_id:null);checks++;
 const row=await db.one<{n:number}>("select count(*)::int n from app.sessions where workspace_id=$1",[a.w]);assert.equal(row.n,1);checks++;
 assert.match((await processWhatsappJoinCommand(db,'test','+19995550999','https://zoom.us/j/12345678901')).reply,/חברו קודם/);checks++;
 // Five meeting reservations consume the count; the sixth never leaves a session.
 for(let i=0;i<4;i++) {
   const s=await db.one<{id:string}>("insert into app.sessions(workspace_id,owner_user_id,source,status) values($1,$2,'bot','scheduled') returning id",[a.w,a.u]);
   await hold(db,a.w,s.id,60,true);
 }
 assert.match((await processWhatsappJoinCommand(db,'test',phone,'https://meet.google.com/xyz-abcd-efg')).reply,/מכסת/);checks++;
 assert.equal((await db.one<{n:number}>("select count(*)::int n from app.sessions where workspace_id=$1",[a.w])).n,5);checks++;
 // A small hours balance reserves only what is left; zero blocks a new join.
 await readQuota(db,b.w);
 await db.query("insert into app.quota_ledger(workspace_id,period,kind,seconds) values($1,app.quota_period(),'adjust',-17341)",[b.w]);
 const s=await db.one<{id:string}>("insert into app.sessions(workspace_id,owner_user_id,source,status) values($1,$2,'bot','scheduled') returning id",[b.w,b.u]);
 await hold(db,b.w,s.id,7200,true);
 assert.equal(await botCaptureBudget(db,b.w,s.id,7200),600);checks++;
 assert.equal((await readQuota(db,b.w)).remaining_seconds,0);checks++;
 // Failed attempts keep their ledger history and can reserve again once released.
 const firstHold=await db.one<{hold_id:string;seconds:number;period:string}>("select hold_id,seconds,period from app.quota_ledger where session_id=$1 and kind='hold'",[s.id]);
 await db.query("insert into app.quota_ledger(workspace_id,period,kind,seconds,session_id,hold_id) values($1,$2,'release',$3,$4,$5)",[b.w,firstHold.period,-Number(firstHold.seconds),s.id,firstHold.hold_id]);
 await hold(db,b.w,s.id,7200,true);
 assert.equal((await db.one<{n:number}>("select count(*)::int n from app.quota_ledger where session_id=$1 and kind='hold'",[s.id])).n,2);checks++;
 assert.equal((await readQuota(db,b.w)).meetings?.used,1);checks++;
 assert.equal(await botCaptureBudget(db,b.w,s.id,7200),600);checks++;
 await hold(db,b.w,s.id,7200,true); // Redelivery never reserves twice.
 assert.equal((await db.one<{n:number}>("select count(*)::int n from app.quota_ledger where session_id=$1 and kind='hold'",[s.id])).n,2);checks++;
 // Revocation does not let a connected phone create another recording.
 await db.query("update app.memberships set revoked_at=now() where user_id=$1 and workspace_id=$2",[a.u,a.w]);
 assert.match((await processWhatsappJoinCommand(db,'test',phone,'https://meet.google.com/xyz-abcd-efg')).reply,/חשבון Wiss פעיל/);checks++;
 // Server-only identity data is inaccessible to the application API role.
 await db.query('savepoint privilege_check');
 await db.query('set local role wiss_api');
 await assert.rejects(db.query('select * from app.whatsapp_join_bindings'),(e:unknown)=>(e as {code:string}).code==='42501');checks++;
 await db.query('rollback to savepoint privilege_check');
 console.log(JSON.stringify({ok:true,checks,rolled_back:true}));
} finally {
 await client.query('rollback');await client.end();
 Object.assign(pools,previousPools);
}

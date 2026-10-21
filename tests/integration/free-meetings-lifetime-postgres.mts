/** Read-only PostgreSQL verification of the real quota query against CTE fixtures. */
import pg from 'pg';
import assert from 'node:assert/strict';
import { readMeetings } from '../../src/lib/server/quota';
import type { Db } from '../../src/lib/server/db';

const client = new pg.Client({
  connectionString: process.env.DATABASE_URL_WORKER || process.env.DATABASE_URL,
  ssl: process.env.DATABASE_CA_CERT ? { ca: process.env.DATABASE_CA_CERT, rejectUnauthorized: true } : undefined,
});
type Entry = { id: string; workspace_id: string; period: string; kind: string; session_id: string | null; hold_id: string };
let ledger: Entry[] = [];
let plan = 'trial';
const add = (session: string | null, hold: string, kind: string, period = '2026-08', workspace = 'fixture') => {
  ledger.push({ id: `entry-${ledger.length}`, workspace_id: workspace, period, kind, session_id: session, hold_id: hold });
};
const db = { maybe: async (sql: string, params: unknown[]) => {
  const query = sql.replaceAll('app.quota_ledger', 'fixture_ledger').replaceAll('app.workspaces', 'fixture_workspaces')
    .replaceAll('app.plans', 'fixture_plans').replaceAll('app.quota_period()', "'2026-10'");
  const result = await client.query(`with
    fixture_ledger as (select * from jsonb_to_recordset($3::jsonb) as x(id text, workspace_id text, period text, kind text, session_id text, hold_id text)),
    fixture_workspaces as (select 'fixture'::text id, $4::text plan_code),
    fixture_plans as (select $4::text code, case when $4 = 'pro' then null else 5 end quota_meetings)
    ${query}`, [...params, JSON.stringify(ledger), plan]);
  return result.rows[0] ?? null;
}} as unknown as Db;
await client.connect();
try {
  await client.query('begin read only');
  for (let i = 0; i < 5; i++) { add(`s${i}`, `h${i}`, 'hold'); add(`s${i}`, `h${i}`, 'release'); add(`s${i}`, `h${i}`, 'consume'); }
  assert.equal((await readMeetings(db, 'fixture'))?.remaining, 0, 'prior-month usage blocks the sixth free meeting');
  ledger = ledger.map(e => ({ ...e, period: '2025-01' }));
  assert.equal((await readMeetings(db, 'fixture'))?.used, 5, 'older history is still counted');
  ledger = ledger.map(e => ({ ...e, session_id: null }));
  assert.equal((await readMeetings(db, 'fixture'))?.used, 5, 'deleting recordings cannot replenish the allowance');
  plan = 'basic';
  assert.equal((await readMeetings(db, 'fixture'))?.used, 0, 'non-free meeting plans retain monthly scope');
  plan = 'pro';
  assert.equal(await readMeetings(db, 'fixture'), null, 'paid time-metered plans retain no meeting cap');
  plan = 'trial'; ledger = [];
  add('cancelled', 'cancelled-hold', 'hold'); add('cancelled', 'cancelled-hold', 'release');
  add('retry', 'old-hold', 'hold'); add('retry', 'old-hold', 'release'); add('retry', 'new-hold', 'hold', '2026-10');
  add('other', 'other-hold', 'hold', '2026-10', 'other-workspace');
  assert.equal((await readMeetings(db, 'fixture'))?.used, 1, 'refunds, retry history and other tenants do not inflate usage');
  assert.equal((await readMeetings(db, 'fixture', 'retry'))?.used, 0, 'dispatch excludes its own existing reservation');
  ledger = ledger.map(e => ({ ...e, session_id: null }));
  assert.equal((await readMeetings(db, 'fixture'))?.used, 1, 'deleted refunded attempts remain refunded');
  console.log('PASS: 8 PostgreSQL lifetime-meeting checks; read-only synthetic fixtures only.');
} finally { await client.query('rollback'); await client.end(); }

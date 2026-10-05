import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { refreshCalendarJoinIntentSql } from '../../src/lib/server/calendarPreferences';

// Explicit opt-in DB. Only a session-local temporary table is changed; the
// production query is exercised with its table name redirected to that fixture.
test('preference changes refresh unchanged events without reviving cancelled or other users events', { skip: !process.env.CALENDAR_TEST_DATABASE_URL }, async () => {
  const db = new pg.Client({ connectionString: process.env.CALENDAR_TEST_DATABASE_URL });
  await db.connect();
  try {
    await db.query('begin');
    await db.query(`create temporary table calendar_preference_fixture (
      id text, user_id text default 'owner', starts_at timestamptz default now()+interval '1 hour',
      join_intent boolean default false, join_forced boolean default false,
      platform text default 'meet', is_all_day boolean default false, self_response text,
      dispatched_session_id text, hidden_at timestamptz, join_cancelled_at timestamptz,
      updated_at timestamptz default now()
    ) on commit drop`);
    await db.query(`insert into calendar_preference_fixture(id) values
      ('unchanged'),('zoom'),('teams'),('declined'),('all-day'),('cancelled'),
      ('hidden'),('dispatched'),('past'),('other-user'),('forced'),('unsupported')`);
    await db.query(`update calendar_preference_fixture set
      platform=case id when 'zoom' then 'zoom' when 'teams' then 'teams' when 'unsupported' then 'other' else platform end,
      user_id=case when id='other-user' then 'other' else user_id end,
      starts_at=case when id='past' then now()-interval '1 hour' else starts_at end,
      self_response=case when id='declined' then 'declined' end,
      is_all_day=(id='all-day'), join_forced=(id='forced'),
      join_cancelled_at=case when id='cancelled' then now() end,
      hidden_at=case when id='hidden' then now() end,
      dispatched_session_id=case when id='dispatched' then 'session' end`);
    const sql = refreshCalendarJoinIntentSql.replace('app.calendar_events', 'calendar_preference_fixture');
    await db.query(sql, ['owner', true]);
    const joined = async () => (await db.query('select id from calendar_preference_fixture where join_intent order by id')).rows.map(r=>r.id);
    assert.deepEqual(await joined(), ['forced','teams','unchanged','zoom']);
    // No provider event changed or full sync ran between these toggles.
    await db.query(sql, ['owner', false]);
    assert.deepEqual(await joined(), ['forced']);
    await db.query(sql, ['owner', true]);
    assert.deepEqual(await joined(), ['forced','teams','unchanged','zoom']);
  } finally {
    await db.query('rollback');
    await db.end();
  }
});

import './env/billing-consent';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trialEligible } from '../../src/lib/server/api/subscription';
import { readMeetings } from '../../src/lib/server/quota';
import type { Db } from '../../src/lib/server/db';

function workspace(usedMeetings: number, trialUsed: boolean, exists = true): Db {
  return { maybe: async (sql: string, params: unknown[]) => {
    assert.equal(params[0], 'workspace-under-test');
    if (sql.includes('as meetings_limit')) return { meetings_limit: 5, used: usedMeetings };
    if (sql.includes('trial_used_at')) return exists ? { used: trialUsed } : null;
    throw new Error('Unexpected query');
  }} as unknown as Db;
}

test('exhausting five free meetings blocks recording but does not consume the paid-plan trial', async () => {
  const db = workspace(5, false);
  const quota = await readMeetings(db, 'workspace-under-test');
  assert.equal(quota?.remaining, 0);
  assert.equal(await trialEligible(db, 'workspace-under-test'), true);
});
test('a previously used paid-plan trial is not offered again even after the free quota resets', async () => {
  assert.equal(await trialEligible(workspace(0, true), 'workspace-under-test'), false);
});
test('a missing workspace is not eligible for a trial', async () => {
  assert.equal(await trialEligible(workspace(0, false, false), 'workspace-under-test'), false);
});

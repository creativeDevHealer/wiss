import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requireTrialActivation } from '../../src/lib/server/trial-activation';
import type { Db } from '../../src/lib/server/db';

test('a verified or grandfathered workspace may continue', async () => {
  const db = { one: async (_q: string, args: unknown[]) => { assert.deepEqual(args, ['workspace']); return { allowed: true }; } } as unknown as Db;
  await requireTrialActivation(db, 'workspace');
});
test('unactivated or missing workspace cannot create a recording', async () => {
  for (const row of [{allowed: false}, null]) {
    const db = { one: async () => row } as unknown as Db;
    await assert.rejects(requireTrialActivation(db, 'workspace'), { code: 'payment_required' });
  }
});
test('database failure does not grant the free allowance', async () => {
  const db = { one: async () => {throw new Error('unavailable');} } as unknown as Db;
  await assert.rejects(requireTrialActivation(db, 'workspace'), /unavailable/);
});

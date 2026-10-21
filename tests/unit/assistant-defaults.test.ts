import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assistantObjective, DEFAULT_ASSISTANT_OBJECTIVE } from '../../src/lib/assistant-defaults';

test('unconfigured and cleared assistant instructions use a neutral grounded objective', () => {
  for (const value of [null, undefined, '', '  ']) assert.equal(assistantObjective(value), DEFAULT_ASSISTANT_OBJECTIVE);
  assert.match(DEFAULT_ASSISTANT_OBJECTIVE, /do not assume it is a sales call/);
  assert.match(DEFAULT_ASSISTANT_OBJECTIVE, /rather than inventing/);
});
test('custom instructions are preserved instead of being overwritten by defaults', () => {
  assert.equal(assistantObjective('  עזור לי לבדוק סיכונים בפרויקט.  '), 'עזור לי לבדוק סיכונים בפרויקט.');
});

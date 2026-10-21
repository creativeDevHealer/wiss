import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freePlanLines, planHighlights } from '../../src/lib/plans';
import type { LivePlan } from '../../src/lib/usePlans';
const free: LivePlan = { display_name:'Free',currency:'ILS',extra_seat_cents:null,overage_cents_hour:0,trial_days:null,sort_order:0,price_unavailable:false,code:'trial', quota_meetings:5, quota_seconds:36000, max_session_seconds:7200, seats_included:1, features:{transcript:true}, is_free:true };
test('free pricing shows five total meetings without monthly credits in both languages', () => {
  assert.equal(freePlanLines(free,'he','credits')[0], '5 פגישות בסך הכול');
  assert.equal(freePlanLines(free,'en','credits')[0], '5 meetings in total');
  for (const locale of ['he','en'] as const) for (const unit of ['hours','credits'] as const) {
    assert.doesNotMatch(freePlanLines(free,locale,unit).join(' '), /month|חודש|credits|קרדיטים/i);
  }
});
test('paid credit allowance still renews monthly', () => {
  const pro = {...free,code:'pro',is_free:false,quota_meetings:null};
  assert.match(planHighlights(pro,'he','credits')[0], /קרדיטים בחודש/);
  assert.match(planHighlights(pro,'en','credits')[0], /credits per month/);
});

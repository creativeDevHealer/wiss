-- 0045_trial_basic_auto_join.sql
-- [billing] Calendar auto-join on the Trial ("התנסות") and on Basic. Owner
-- decision, following the existing app: onboarding (step 2, "the meetings Wiss
-- joins") and the home banner offer calendar auto-join to every account. The
-- trial still stops at its 5 meetings a month (quota_meetings, 0043).
--
-- Forward-only and idempotent: every statement can run twice.

update app.plans
   set features = features || '{"auto_join": true}'::jsonb
 where code in ('trial', 'basic');

-- Upcoming meetings the calendar scan already set aside as "not in the plan"
-- are released, so the scan considers them again now that the plan includes
-- auto-join. A meeting whose plan still lacks it is simply marked again.
update app.calendar_events e
   set skip_reason = null
 where e.skip_reason = 'plan'
   and e.starts_at > now()
   and exists (
     select 1
       from app.workspaces w
       join app.plans p on p.code = w.plan_code
      where w.id = e.workspace_id
        and coalesce((p.features ->> 'auto_join')::boolean, false));

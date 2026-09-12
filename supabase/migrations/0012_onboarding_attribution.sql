-- 0012_onboarding_attribution.sql
-- FR-ONB-012: onboarding asks "how did you hear about us". The answer was
-- collected on screen and then discarded — nothing stored it. It belongs on
-- the user: one optional value, answered once, read only in aggregate.

alter table app.users
  add column if not exists attribution text;

comment on column app.users.attribution is
  'Onboarding answer to "how did you hear about us" (FR-ONB-012). Optional; '
  'null when skipped. Read only in aggregate, never shown back to the user.';

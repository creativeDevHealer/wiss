-- User-selected WhatsApp presentation; defaults to full meeting key points.
alter table app.user_preferences add column if not exists whatsapp_summary_style text not null default 'points'
  check (whatsapp_summary_style in ('points', 'brief', 'personal'));
-- Snapshot each multi-part delivery and persist accepted part IDs before retry.
-- Existing delivery RLS and workspace/owner access continue to apply.
alter table app.deliveries add column if not exists whatsapp_parts jsonb;
-- The five-meeting free experience includes summary delivery with explicit opt-in.
update app.plans set features=coalesce(features,'{}'::jsonb)||'{"delivery":true}'::jsonb
 where code='trial' and quota_meetings=5;

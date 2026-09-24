-- 0050_business_video_only.sql
-- [billing] Video recording belongs only to the top self-serve package.
-- Dispatch and ingest already read app.plans.features.video; this migration
-- changes the single entitlement source so existing Pro workspaces record audio
-- only, while Business keeps video.
--
-- Forward-only and idempotent: every statement can run twice.

update app.plans
   set features = coalesce(features, '{}'::jsonb) - 'video'
 where code = 'pro';

update app.plans
   set features = coalesce(features, '{}'::jsonb) || '{"video":true}'::jsonb
 where code = 'business';

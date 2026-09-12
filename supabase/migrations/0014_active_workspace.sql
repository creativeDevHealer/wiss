-- 0014_active_workspace.sql
-- Teams (FR-TEA-001–003): which workspace a person is acting in.
--
-- Every account owns a personal workspace (§4.2), and the principal resolved
-- to it first — so someone invited to a team workspace could accept and still
-- never act in it. The choice now lives with the user's preferences: set when
-- they accept an invitation or switch, honoured by principal resolution, and
-- ignored (falling back to their own workspace) if the membership it names is
-- revoked, the workspace deleted, or the row simply gone.

alter table app.user_preferences
  add column if not exists active_workspace_id char(26)
    references app.workspaces(id) on delete set null;

comment on column app.user_preferences.active_workspace_id is
  'The workspace this user acts in. Only honoured while they hold an accepted, '
  'unrevoked membership in it; otherwise their own workspace applies.';

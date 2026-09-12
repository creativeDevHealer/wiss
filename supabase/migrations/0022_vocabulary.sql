-- 0022_vocabulary.sql
-- Custom vocabulary. FR-ASR-005, FR-ASR-006, §9.2
--
-- The terms a workspace wants the recogniser to get right — company, product and
-- colleague names, jargon — injected as key-term prompts (OpenAI `prompt`,
-- Deepgram `keyterm`). On Hebrew this is the highest-leverage accuracy control
-- there is: a misrecognised name propagates into the summary, the action items
-- and the email.
--
-- Suggestions are harvested, never applied silently: calendar attendee names and
-- words a person corrected in a transcript become candidates the settings screen
-- offers for one-click acceptance.
--
-- term_key is hebrew.searchKey(term) — niqqud stripped, final forms folded,
-- Latin lowercased — so "Kubernetes" and "kubernetes" are one term.

create table if not exists app.vocabulary_terms (
  id            char(26) primary key default app.ulid(),
  workspace_id  char(26) not null references app.workspaces(id) on delete cascade,
  term          text not null,
  term_key      text not null,
  source        text not null default 'manual',
  created_by    char(26) references app.users(id) on delete set null,
  created_at    timestamptz not null default now(),
  unique (workspace_id, term_key),
  constraint vocabulary_term_len check (char_length(term) between 1 and 60),
  constraint vocabulary_source_known check (source in ('manual','suggestion'))
);

create table if not exists app.vocabulary_suggestions (
  id             char(26) primary key default app.ulid(),
  workspace_id   char(26) not null references app.workspaces(id) on delete cascade,
  term           text not null,
  term_key       text not null,
  source         text not null,
  occurrences    int not null default 1,
  first_seen_at  timestamptz not null default now(),
  last_seen_at   timestamptz not null default now(),
  accepted_at    timestamptz,
  dismissed_at   timestamptz,
  unique (workspace_id, term_key),
  constraint vocabulary_suggestion_len check (char_length(term) between 1 and 60),
  constraint vocabulary_suggestion_source check (source in ('calendar','correction'))
);
create index if not exists vocabulary_suggestions_open_idx
  on app.vocabulary_suggestions (workspace_id, occurrences desc)
  where accepted_at is null and dismissed_at is null;

-- Workspace-scoped: every accepted member reads and edits the workspace's list;
-- the API additionally refuses viewers (requireWriter) and plans without
-- `custom_vocab`.
do $$
declare t text;
begin
  foreach t in array array['vocabulary_terms','vocabulary_suggestions']
  loop
    execute format('alter table app.%I enable row level security', t);
    execute format('alter table app.%I force row level security', t);
    execute format('drop policy if exists %I on app.%I', t || '_read', t);
    execute format($p$create policy %I on app.%I for select
      using (workspace_id in (select app.member_workspaces()))$p$, t || '_read', t);
    execute format('drop policy if exists %I on app.%I', t || '_write', t);
    execute format($p$create policy %I on app.%I for all
      using (workspace_id in (select app.member_workspaces()))
      with check (workspace_id in (select app.member_workspaces()))$p$, t || '_write', t);
  end loop;
end $$;

grant select, insert, update, delete on app.vocabulary_terms, app.vocabulary_suggestions to wiss_api;

-- The hourly harvest reads corrected utterances since its watermark; without
-- this it would scan every partition of the largest table in the schema.
create index if not exists utterances_corrected_idx
  on app.utterances (edited_at)
  where text_original is not null;

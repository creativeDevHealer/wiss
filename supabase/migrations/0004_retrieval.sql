-- 0004_retrieval.sql
-- Retrieval, the real-time assistant, and the knowledge base. §4.4

-- Embeddings carry workspace_id directly. §5.2 "the retrieval trap": vector
-- search is where tenant isolation is most often lost, because a
-- nearest-neighbour query has no natural join to the permission model. Two
-- independent controls -- this column under RLS, and an explicit workspace
-- predicate before the ANN operator in every query.
create table if not exists app.embeddings (
  id                 char(26) primary key default app.ulid(),
  workspace_id       char(26) not null,
  source             app.embed_source not null,
  source_id          char(26) not null,
  session_id         char(26) references app.sessions(id) on delete cascade,
  kb_document_id     char(26),                       -- fk added below
  chunk_seq          int not null default 0,
  content            text not null,                  -- the exact text embedded, for reranking
  embedding          vector(1536) not null,
  metadata           jsonb not null default '{}',
  created_at         timestamptz not null default now(),
  unique (source, source_id, chunk_seq)
);

create index if not exists embeddings_hnsw on app.embeddings
  using hnsw (embedding vector_cosine_ops) with (m = 16, ef_construction = 64);
create index if not exists embeddings_tenant_idx on app.embeddings (workspace_id, source);
create index if not exists embeddings_session_idx on app.embeddings (session_id);

create table if not exists app.assistant_profiles (
  id                       char(26) primary key default app.ulid(),
  user_id                  char(26) not null unique references app.users(id) on delete cascade,
  meeting_type             text not null default 'general',
  business_context         text not null default '',
  context_is_draft         boolean not null default false, -- true when system-generated
  objective                text not null default '',
  objective_is_draft       boolean not null default false,
  style                    text not null default 'professional',
  max_suggestions_per_5min int not null default 3,
  updated_at               timestamptz not null default now(),
  constraint cadence_sane check (max_suggestions_per_5min between 0 and 10)
);

create table if not exists app.kb_documents (
  id                 char(26) primary key default app.ulid(),
  workspace_id       char(26) not null references app.workspaces(id) on delete cascade,
  filename           text not null,
  mime               text not null,
  bytes              bigint not null,
  storage_key        text not null,
  uploaded_by        char(26) not null references app.users(id),
  indexed_at         timestamptz,
  index_error        text,
  created_at         timestamptz not null default now()
);
create index if not exists kb_documents_workspace_idx on app.kb_documents (workspace_id);

alter table app.embeddings drop constraint if exists embeddings_kb_document_id_fkey;
alter table app.embeddings add constraint embeddings_kb_document_id_fkey
  foreign key (kb_document_id) references app.kb_documents(id) on delete cascade;

create table if not exists app.suggestions (
  id                 char(26) primary key default app.ulid(),
  session_id         char(26) not null references app.sessions(id) on delete cascade,
  workspace_id       char(26) not null,
  trigger            app.trigger_kind not null,
  text               text not null,
  rationale          text,
  kb_document_id     char(26) references app.kb_documents(id) on delete set null,
  window_start_ms    int,
  window_end_ms      int,
  shown_at           timestamptz not null default now(),
  latency_ms         int,
  feedback           smallint,                       -- -1 unhelpful, +1 helpful, null none
  constraint feedback_range check (feedback is null or feedback in (-1, 1))
);
create index if not exists suggestions_session_idx on app.suggestions (session_id, shown_at);

-- Chat turns against a session or across the workspace. Answers are stored with
-- their citations so a claim shown to a user stays verifiable after the fact.
create table if not exists app.chat_turns (
  id                 char(26) primary key default app.ulid(),
  workspace_id       char(26) not null,
  user_id            char(26) not null references app.users(id) on delete cascade,
  session_id         char(26) references app.sessions(id) on delete cascade,
  question           text not null,
  answer             text not null default '',
  citations          jsonb not null default '[]',    -- [{session_id, utterance_id, quote}]
  model              text,
  prompt_version     text,
  created_at         timestamptz not null default now()
);
create index if not exists chat_turns_scope_idx
  on app.chat_turns (workspace_id, user_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Permission-safe retrieval. §5.2
-- The workspace predicate is applied before the ANN operator so the index is
-- searched within the tenant rather than filtered after ranking -- filtering
-- afterwards leaks through result counts and silently degrades relevance,
-- because the top-k is consumed by rows the user cannot see.
-- The readable session set is resolved through an RLS-scoped query first and
-- passed in; belt and braces, either control alone still holds.
-- ---------------------------------------------------------------------------
create or replace function app.search_embeddings(
  ws            char(26),
  readable      char(26)[],
  query_vec     vector(1536),
  want          int default 40
)
returns table (
  id char(26), source app.embed_source, source_id char(26),
  session_id char(26), content text, distance real
)
language sql stable as $fn$
  select e.id, e.source, e.source_id, e.session_id, e.content,
         (e.embedding <=> query_vec)::real as distance
    from app.embeddings e
   where e.workspace_id = ws
     and (e.session_id is null or e.session_id = any(readable))
   order by e.embedding <=> query_vec
   limit want
$fn$;

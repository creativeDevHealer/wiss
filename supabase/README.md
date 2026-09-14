# Database

Postgres, per the technical design §4–§5. Two schemas: `app` for everything the
product owns, `jobs` for the queue.

## What is here

| File | |
|---|---|
| `migrations/0001_foundations.sql` | extensions, ULID generation, the enumerations of §4.1 |
| `migrations/0002_identity.sql` | users, credentials, auth sessions, workspaces, memberships, folders |
| `migrations/0003_sessions.sql` | sessions, participants, utterances (partitioned), summaries, action items, shares |
| `migrations/0004_retrieval.sql` | embeddings, assistant profiles, knowledge base, suggestions, `search_embeddings()` |
| `migrations/0005_platform.sql` | integrations, calendar, the quota ledger, deliveries, consent, billing, audit |
| `migrations/0006_jobs.sql` | the queue, dead letters, schedules |
| `migrations/0007_rls.sql` | row-level security — §5 in policy form |
| `migrations/0008_plans_seed.sql` | the entitlement table, seeded |
| `migrations/0009_rls_recursion.sql` | breaks a policy cycle introduced by 0007 |
| `migrations/0010_search_path.sql` | pins every function's `search_path` |
| `migrations/0011_supabase_auth.sql` | maps Supabase Auth identities onto app users |
| `migrations/0012_onboarding_attribution.sql` | the onboarding "how did you hear about us" answer |
| `migrations/0013_share_ranges.sql` | ranged (clip) shares |
| `migrations/0014_active_workspace.sql` | the user's active workspace |
| `migrations/0015_inbound_webhooks.sql` | lookup columns for WhatsApp STOP and Zoom deauthorisation |
| `migrations/0016_organise.sql` | folders, tags, favourites, comments |
| `migrations/0017_mfa.sql` | two-step verification state |
| `migrations/0018_delivery_pause.sql` | per-workspace delivery pause (incident runbook) |
| `migrations/0019_partition_names.sql` | monthly partition naming |
| `migrations/0020_capture_pipeline.sql` | capture columns (chunks, provenance, delays, assistant override), recording consent |
| `migrations/0021_calendar_integrations.sql` | calendar attendees, dispatch bookkeeping, pending token revocations |
| `migrations/0022_vocabulary.sql` | custom vocabulary and harvested suggestions (FR-ASR-005/006) |
| `migrations/0023_pipeline_schedules.sql` | capture scan and vocabulary harvest schedules |
| `migrations/0025_meetings.sql` | utterance cascade, overview citations, summary sections and versions, search key, clips, silences |
| `migrations/0029_delivery_hold.sql` | the `awaiting_confirmation` delivery status (its own transaction) |
| `migrations/0030_assistant_delivery.sql` | recipient override, suppressions, confirmations, notification log, encrypted recipients |
| `migrations/0033_account.sql` | profile and preference columns, onboarding progress, pending invitations, recovery codes, account exports |
| `migrations/0037_billing_plans_ledger.sql` | plans per §13.1, the ledger rules, the retired trial plan |
| `migrations/0038_billing_accounts.sql` | billing profiles, auto-recharge, tax documents |
| `migrations/0041_platform_controls.sql` | shared rate limits, idempotency, feature flags, key rotation |
| `migrations/0042_data_lifecycle.sql` | media-only retention and the complete purge |
| `migrations/0044_calendar_attendee_names.sql` | strips stored calendar attendee names and the vocabulary suggestions harvested from them |

Numbers 0024, 0026–0028, 0031–0032, 0034–0036 and 0039–0040 were
reserved for parallel work areas and left unused; the runner orders by name, so
the gaps are harmless.

Apply them with `npm run migrate`; `npm run migrate:status` lists what is
pending. The runner records each file's checksum, so an already-applied
migration that has since been edited is reported rather than silently reapplied —
editing history is how environments diverge.

## Connecting

The application needs a real Postgres connection, not PostgREST. Row-level
security contexts (`set local role`, `set_config('app.user_id')`), advisory
locks and `for update skip locked` are all unavailable over the REST API, and
all three are load-bearing.

On Supabase, take **Project settings → Database → Connection string → Session
pooler**:

```
postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres
```

Not the direct `db.<ref>.supabase.co` host: newer projects route it over IPv6
only and it will not resolve from most machines.

Do not put `?sslmode=require` in the URL. `pg` v8.23 reads that as
`verify-full`, and the pooler presents a self-signed chain, so the connection is
refused. TLS is configured by the driver options in `src/lib/server/db.ts`
instead. To verify the chain properly in production, put the provider's CA PEM
in `DATABASE_CA_CERT` and the driver pins it.

## The two roles

This is the whole of §5.3, and it is worth understanding before changing
anything in `db.ts`.

| Role | `rolbypassrls` | Used by |
|---|---|---|
| `postgres` (owner) | **true** | migrations, workers, authentication |
| `wiss_api` | **false** | every request handler |

The API pool authenticates as the owner but enters every transaction with
`set local role wiss_api`, so policies bind even though the connection itself
could bypass them. `set local` ties the role and `app.user_id` to the
transaction, so a pooled connection handed to the next request cannot inherit
the previous user's identity — the failure that makes connection pooling and RLS
dangerous together.

Workers connect as the owner and legitimately act across tenants. §5.3 governs
that with three rules, the third of which is that any worker query without a
tenant predicate carries a comment naming the reason.

## Row-level security

§5.1 is the only definition of read access, and `sessions_read` is the only
place it is written down:

- **A1** they own it
- **A2** they hold an active `admin` membership in the session's workspace
- **A3** an active membership plus a folder grant
- **A4** an unexpired explicit share

Child tables (`utterances`, `summaries`, `action_items`, …) inherit reachability
through `app.readable_session_ids()`, which is a plain stable function — not
`security definer` — so selecting from it applies the parent policy. Making it a
definer function would mean writing §5.1 down a second time, which is the one
thing §5.1 says not to do.

Two things learned building this, both of which will bite anyone extending it:

**Policy cycles.** `sessions_read` originally referenced `app.session_shares`
inline, whose own policy reached back to `app.sessions`: "infinite recursion
detected in policy for relation sessions". Grant sets are resolved through
`security definer` helpers (`shared_session_ids()`, `granted_folder_ids()`)
instead, which run as the owner and so read the grant tables without triggering
their policies. 0009 is that fix.

**Soft deletes cannot be done under RLS.** `sessions_read` carries
`deleted_at is null`, and Postgres checks the *new* row against the table's
policies on `UPDATE` — so setting `deleted_at` fails with "new row violates
row-level security policy". The write's entire purpose is to make the row
invisible, which is the one thing the policy forbids. `DELETE /sessions/:id`
therefore authorises through RLS and performs the write on the service pool.

`npm run test:rls` asserts all of this against the real database, including the
two retrieval controls of §5.2 **independently**: removing either the workspace
predicate inside `search_embeddings()` or the RLS policy on `app.embeddings`
fails a different test.

## Extensions

`pgcrypto` lives in the `extensions` schema on Supabase, not `public`. That is
why `app.ulid()` pins `search_path = extensions, public, pg_catalog` — without
it, every insert that defaults its primary key fails under `wiss_api` with
"function gen_random_bytes(integer) does not exist". Pinning on the function
rather than widening the role's path is also the safer half: a `SECURITY
DEFINER` function with a caller-controlled `search_path` is a
privilege-escalation primitive.

`vector`, `pg_trgm` and `citext` are in `public`.

## Partitions

`app.utterances` and `app.audit_log` are partitioned monthly from day one — a
two-hour meeting produces 1,500–3,000 utterance rows, and retrofitting
partitioning onto a live table that size is painful. `app.ensure_month_partition()`
creates them; the `maintenance.partitions` job keeps three months ahead.

Postgres requires the partition key in every unique constraint, so the design's
`unique (session_id, seq)` carries `created_at` alongside it. All of a session's
utterances are written in one pass, so the pair is still unique in practice.

## Storage

Buckets are created by `npm run setup`, all private. Access is a signed URL
minted after an authorised read, never a public object. The path scheme is
`{bucket}/{workspace_id}/{session_id}/{artifact}.{ext}` — workspace-first, which
is what makes the deletion cascade of §21.2 a prefix delete rather than a crawl.

`media-raw` is write-once and is the only artefact whose loss is unrecoverable.

## Supabase Auth settings the application depends on

Identity is Supabase's (0011); these are the dashboard settings the code assumes.
Each one is stated here because a toggle nobody remembers setting is how a
requirement silently stops holding.

**Password hashing — FR-AUTH-003.** Supabase Auth (GoTrue) hashes passwords with
bcrypt at its built-in cost (10 at the time of writing). The requirement is
argon2id or bcrypt cost ≥ 12, and **the cost is not configurable on the hosted
platform** — there is no dashboard setting or API for it. Options, for the
operator to decide: accept cost 10 with a documented exception; self-host
GoTrue (the cost is a compile-time constant there); or ask Supabase support. The
application itself stores no password hashes: `app.user_credentials` is
superseded (0011). The scrypt helper in `src/lib/server/crypto.ts` is used only
to hash MFA recovery codes (0033), with a per-code salt.

**Reset links — FR-AUTH-004.** Authentication → Providers → Email → *Email OTP
expiration*: set to **3600** seconds. Links are single-use by Supabase's design.
The reset flow lands on `/api/v1/auth/callback?flow=recovery`, which exchanges
the link and sets a one-hour recovery cookie; `/reset/confirm` refuses to set a
password without it.

**Email templates — cross-browser links.** The default templates send a PKCE
`?code=` link, which works only in the browser that asked for it. So a link
opened on a phone works too, set (Authentication → Emails):

    Confirm signup:  {{ .SiteURL }}/api/v1/auth/callback?flow=signup&token_hash={{ .TokenHash }}&type=signup&next=/onboarding
    Reset password:  {{ .SiteURL }}/api/v1/auth/callback?flow=recovery&token_hash={{ .TokenHash }}&type=recovery

The callback accepts both shapes; with the default templates a link opened in
another browser still confirms the address, and the person is told to sign in.

**Confirm email — FR-AUTH-002.** Either setting works. With confirmation on
(recommended) Supabase refuses sign-in until the link is followed and `/login`
offers to resend it. With it off, the application sends its own verification
link (`app.auth_tokens`, 0033) and `requireVerifiedEmail` refuses to process any
meeting until it is followed.

**Service-role key.** `SUPABASE_SERVICE_ROLE_KEY` is required for: signing in
with a recovery code (the lost authenticator is removed through the admin API),
banning an account during its 30-day deletion grace, and deleting the Supabase
account at the purge (`maintenance.account_lifecycle`). Without it, recovery
codes are refused without being spent, and the purge dead-letters with a
configuration error instead of leaving the account half-deleted.

**Revoking a single session.** Settings → Security signs one device out by
deleting its `auth.sessions` row (refresh tokens cascade). Newer projects no
longer let the `postgres` role modify the `auth` schema; if that delete is
refused the screen says so and "sign out all others" still works. To enable it:

    grant delete on auth.sessions to postgres;

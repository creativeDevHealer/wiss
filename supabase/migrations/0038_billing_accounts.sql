-- 0038_billing_accounts.sql
-- [billing] Billing profile and auto-recharge settings, the local mirror of
-- paid charges, Israeli tax invoices/receipts and credit notes, once-per-period
-- quota alerts, and subscription trial / seat columns.
-- FR-BIL-004, FR-BIL-005, FR-BIL-013, FR-BIL-015, FR-BIL-016, FR-TEA-008.

-- ---------------------------------------------------------------------------
-- Billing profile, one per workspace. The customer details an Israeli tax
-- invoice names (legal name, ח.פ / ע.מ, address, invoice email), the provider
-- customer id, and the auto-recharge switch — off by default (FR-BIL-004).
-- ---------------------------------------------------------------------------
create table if not exists app.billing_profiles (
  workspace_id                     char(26) primary key references app.workspaces(id) on delete cascade,
  legal_name                       text,
  tax_id                           text,          -- ח.פ / ע.מ / ת.ז, digits only
  address                          text,
  invoice_email                    citext,
  psp_customer_id                  text unique,
  auto_recharge_enabled            boolean not null default false,
  auto_recharge_hours              int not null default 5,
  auto_recharge_threshold_seconds  int not null default 1800,
  auto_recharge_disabled_reason    text,          -- set when the system turned it off
  auto_recharge_changed_at         timestamptz,
  trial_used_at                    timestamptz,   -- one card-gated trial per workspace
  updated_at                       timestamptz not null default now(),
  constraint billing_auto_recharge_hours_sane check (auto_recharge_hours between 1 and 50),
  constraint billing_auto_recharge_threshold_sane
    check (auto_recharge_threshold_seconds between 0 and 36000),
  constraint billing_tax_id_shape check (tax_id is null or tax_id ~ '^[0-9]{5,9}$')
);

alter table app.billing_profiles enable row level security;
alter table app.billing_profiles force row level security;
drop policy if exists billing_profiles_admin on app.billing_profiles;
create policy billing_profiles_admin on app.billing_profiles for all
  using (workspace_id in (select app.admin_workspaces()))
  with check (workspace_id in (select app.admin_workspaces()));

-- ---------------------------------------------------------------------------
-- Subscription mirror: trial end and its reminder (FR-BIL-016), extra seats
-- (FR-TEA-008), and the provider item ids a seat change or plan swap edits.
-- ---------------------------------------------------------------------------
alter table app.subscriptions add column if not exists trial_end timestamptz;
alter table app.subscriptions add column if not exists trial_reminder_sent_at timestamptz;
alter table app.subscriptions add column if not exists extra_seats int not null default 0;
alter table app.subscriptions add column if not exists psp_base_item_id text;
alter table app.subscriptions add column if not exists psp_seat_item_id text;

alter table app.subscriptions drop constraint if exists subscriptions_extra_seats_sane;
alter table app.subscriptions add constraint subscriptions_extra_seats_sane
  check (extra_seats between 0 and 490);

-- ---------------------------------------------------------------------------
-- Paid charges, mirrored from the provider: one row per successful payment —
-- a subscription invoice, a top-up checkout, an auto-recharge. What refunds are
-- computed against (FR-BIL-013) and what a tax document is issued for
-- (FR-BIL-015).
--
-- No foreign key to workspaces, like audit_log: financial records are kept for
-- the statutory retention period even if the workspace row is ever removed.
-- ---------------------------------------------------------------------------
create table if not exists app.billing_charges (
  id                char(26) primary key default app.ulid(),
  workspace_id      char(26) not null,
  kind              text not null,
  psp_payment_ref   text not null unique,      -- the provider's payment id
  psp_invoice_id    text,
  description       text not null,
  amount_agorot     int not null,              -- gross, VAT included
  currency          text not null default 'ILS',
  hours             int,                       -- purchased hours, for top-ups
  topup_period      char(7),                   -- the month those hours belong to
  paid_at           timestamptz not null,
  refunded_agorot   int not null default 0,
  refunded_at       timestamptz,
  created_at        timestamptz not null default now(),
  constraint billing_charges_kind check (kind in ('subscription','topup','auto_recharge')),
  constraint billing_charges_amounts
    check (amount_agorot >= 0 and refunded_agorot between 0 and amount_agorot)
);
create index if not exists billing_charges_workspace_idx
  on app.billing_charges (workspace_id, paid_at desc);

alter table app.billing_charges enable row level security;
alter table app.billing_charges force row level security;
drop policy if exists billing_charges_read on app.billing_charges;
create policy billing_charges_read on app.billing_charges for select
  using (workspace_id in (select app.admin_workspaces()));

-- ---------------------------------------------------------------------------
-- Tax documents. FR-BIL-015
--
-- An Israeli "חשבונית מס / קבלה" per paid charge and a "חשבונית זיכוי" per
-- refund, each numbered sequentially and without gaps within its series. The
-- number is allocated from tax_document_series in the same transaction that
-- inserts the document, so a rolled-back issue gives its number back.
--
-- Supplier and customer are snapshots: a document states who the parties were
-- when it was issued, and a later profile edit must not rewrite it. Documents
-- are immutable — the API role may only read them.
-- ---------------------------------------------------------------------------
create table if not exists app.tax_document_series (
  series       text primary key,
  next_number  bigint not null default 1,
  constraint tax_document_series_positive check (next_number >= 1)
);
insert into app.tax_document_series (series, next_number) values
  ('invoice_receipt', 1),
  ('credit_note', 1)
on conflict (series) do nothing;

create table if not exists app.tax_documents (
  id                   char(26) primary key default app.ulid(),
  workspace_id         char(26) not null,
  charge_id            char(26) not null references app.billing_charges(id),
  kind                 text not null,
  series               text not null references app.tax_document_series(series),
  number               bigint not null,
  source_ref           text not null unique,    -- 'charge:<id>' or 'refund:<provider refund id>'
  related_document_id  char(26) references app.tax_documents(id),
  issued_at            timestamptz not null default now(),
  supplier             jsonb not null,
  customer             jsonb not null,
  description          text not null,
  net_agorot           int not null,
  vat_agorot           int not null,
  gross_agorot         int not null,
  vat_rate             numeric(5,2) not null,
  currency             text not null default 'ILS',
  psp_payment_ref      text,
  unique (series, number),
  constraint tax_documents_kind check (kind in ('invoice_receipt','credit_note')),
  constraint tax_documents_sum check (net_agorot + vat_agorot = gross_agorot)
);
create index if not exists tax_documents_workspace_idx
  on app.tax_documents (workspace_id, issued_at desc);

alter table app.tax_documents enable row level security;
alter table app.tax_documents force row level security;
drop policy if exists tax_documents_read on app.tax_documents;
create policy tax_documents_read on app.tax_documents for select
  using (workspace_id in (select app.admin_workspaces()));

-- ---------------------------------------------------------------------------
-- Quota alerts: at most one 80% warning and one exhaustion notice per
-- workspace per period (FR-BIL-005, FR-NOT-005), however many times usage
-- crosses the line as top-ups and upgrades move it.
-- ---------------------------------------------------------------------------
create table if not exists app.quota_alerts (
  workspace_id  char(26) not null references app.workspaces(id) on delete cascade,
  period        char(7) not null,
  kind          text not null,
  created_at    timestamptz not null default now(),
  primary key (workspace_id, period, kind),
  constraint quota_alerts_kind check (kind in ('warning','exhausted','recharge_cap'))
);

alter table app.quota_alerts enable row level security;
alter table app.quota_alerts force row level security;
drop policy if exists quota_alerts_read on app.quota_alerts;
create policy quota_alerts_read on app.quota_alerts for select
  using (workspace_id in (select app.member_workspaces()));

-- ---------------------------------------------------------------------------
-- Privileges. 0007's default privileges grant the API role everything on new
-- tables; the financial record is narrowed back to read-only, and the number
-- series is not reachable from a request at all.
-- ---------------------------------------------------------------------------
grant select, insert, update on app.billing_profiles to wiss_api;
revoke delete on app.billing_profiles from wiss_api;
grant select on app.billing_charges, app.tax_documents, app.quota_alerts to wiss_api;
revoke insert, update, delete on app.billing_charges, app.tax_documents, app.quota_alerts from wiss_api;
revoke all on app.tax_document_series from wiss_api;

-- ---------------------------------------------------------------------------
-- Trial reminders: hourly, so a reminder goes out at least 48 h before the
-- first charge even if the provider's trial_will_end event is lost.
-- ---------------------------------------------------------------------------
insert into jobs.schedules (name, queue, interval_seconds, next_run_at) values
  ('billing.trials', 'maintenance.billing_trials', 3600, now())
on conflict (name) do nothing;

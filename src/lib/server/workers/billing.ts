import "server-only";
import { withService, withServiceTx } from "../db";
import { capabilities, env } from "../env";
import { QUEUES } from "../jobs";
import { audit } from "../audit";
import { psp, type PspSubscription } from "../adapters/psp";
import { PspError } from "../stripe";
import { cancelDeletedWorkspaceSubscription } from "../billingDeletion";
import {
  applyPaidTopup,
  applyPspEvent,
  mirrorSubscription,
  resolveWorkspaceForSubscription,
} from "../api/billing";
import { issueTaxDocument, notifyBilling, sendTrialReminder, settleCreditNotes } from "../api/subscription";
import type { Handler, HandlerMap } from "./types";

/**
 * Billing maintenance: quota rollover, PSP reconcile, PSP webhook apply,
 * auto-recharge charges and trial reminders. §14, §17.5
 *
 * Split out of the former single workers.ts; the runner in ./index.ts merges
 * every module's handler map. See ./index.ts for the two rules that hold in
 * every handler (idempotent; every dead letter reaches a failure state).
 */

/**
 * Writes each workspace's grant for the new period. [FR-BIL-002]
 *
 * Runs at 00:00 on the 1st, Asia/Jerusalem, and hourly as a safety net. It is
 * no longer what makes a quota appear — every read computes the grant it finds
 * missing (0037) — but it means the ledger holds the month's grant for every
 * workspace, idle or not, from the first minute.
 *
 * There is no expiry step. A top-up counts only in its own month because the
 * balance is per period; the 'expire' rows the old sweep wrote docked a later
 * month and were reversed by 0037.
 *
 * Batches of 200 per transaction: each grant takes its workspace's advisory
 * lock until commit, and one transaction over every workspace would hold
 * thousands of them.
 */
const rolloverQuota: Handler = async () => {
  let after = "";
  let checked = 0;
  let granted = 0;
  for (;;) {
    // tenancy: exempt — monthly grant sweep over every live workspace, in keyset batches.
    const batch = await withServiceTx(async (db) => {
      const res = await db.query<{ id: string; granted: number }>(
        `with b as (
           select id from app.workspaces
            where deleted_at is null and id > $1
            order by id limit 200)
         select id, app.ensure_period_grant(id) as granted from b order by id`,
        [after],
      );
      return res.rows;
    });
    if (!batch.length) break;
    checked += batch.length;
    granted += batch.filter((r) => Number(r.granted) > 0).length;
    after = batch[batch.length - 1].id;
    if (batch.length < 200) break;
  }

  // jobs.schedules knows only fixed intervals; the month-start run is kept on
  // the next 1st, 00:00 Asia/Jerusalem, whichever run gets here first.
  // tenancy: exempt — scheduler bookkeeping, no tenant data.
  await withService((db) =>
    db.query(
      `update jobs.schedules
          set next_run_at = (date_trunc('month', now() at time zone 'Asia/Jerusalem') + interval '1 month')
                              at time zone 'Asia/Jerusalem'
        where name = 'quota.rollover.month_start'`,
    ),
  );
  return { checked, granted };
};

/**
 * Re-reads every live subscription from the provider and repairs drift. §14.5
 *
 * Every page of every live status — not the first hundred rows — and then the
 * local rows the provider did not list, re-read one by one (a missed
 * `deleted` event leaves a local row "active" that the provider ended). Plan,
 * status, period end, cancel flag and seat quantity are repaired through the
 * same mirror the webhook uses. Charges still owed a tax document or credit
 * note get them here once the supplier details are configured.
 */
const reconcileBilling: Handler = async () => {
  const provider = psp();
  if (!provider.configured) return { skipped: "not_configured" };

  const seen = new Set<string>();
  let checked = 0;
  let repaired = 0;
  let unmatched = 0;

  const repair = async (sub: PspSubscription, fallbackWorkspace?: string) => {
    // Tenant predicate: the workspace named by the subscription's metadata or by the provider ids we stored.
    const outcome = await withServiceTx(async (db) => {
      const workspaceId = (await resolveWorkspaceForSubscription(db, sub)) ?? fallbackWorkspace ?? null;
      if (!workspaceId) return { workspaceId: null, changed: false, planChanged: false, from: null, to: null };
      const r = await mirrorSubscription(db, workspaceId, sub, new Date(), { force: true });
      return { workspaceId, changed: r.changed, planChanged: r.planChanged, from: r.planFrom, to: r.planTo };
    });
    if (!outcome.workspaceId) {
      unmatched++;
      return;
    }
    if (outcome.changed) repaired++;
    if (outcome.planChanged) {
      await audit({
        workspaceId: outcome.workspaceId,
        action: "billing.plan_changed",
        metadata: { from: outcome.from, to: outcome.to, source: "reconcile" },
      });
    }
  };

  for (const status of ["active", "trialing", "past_due"]) {
    let cursor: string | null = null;
    do {
      const page = await provider.listSubscriptions(status, cursor);
      for (const sub of page.data) {
        seen.add(sub.id);
        checked++;
        await repair(sub);
      }
      cursor = page.hasMore && page.data.length ? page.data[page.data.length - 1].id : null;
    } while (cursor);
  }

  let after = "";
  for (;;) {
    // tenancy: exempt — reconcile sweep over locally live subscriptions, keyset-paginated.
    const rows = await withService((db) =>
      db.query<{ workspace_id: string; psp_subscription_id: string }>(
        `select workspace_id, psp_subscription_id from app.subscriptions
          where status in ('active','trialing','past_due') and psp_subscription_id is not null
            and workspace_id > $1
          order by workspace_id limit 100`,
        [after],
      ),
    );
    if (!rows.rows.length) break;
    for (const row of rows.rows) {
      if (seen.has(row.psp_subscription_id)) continue;
      checked++;
      const remote = await provider.getSubscription(row.psp_subscription_id);
      await repair(
        remote ?? {
          // The provider has no such subscription: it is over.
          id: row.psp_subscription_id,
          customerId: null,
          status: "canceled",
          currentPeriodEnd: null,
          cancelAtPeriodEnd: false,
          trialEnd: null,
          metadata: {},
          items: [],
        },
        row.workspace_id,
      );
    }
    after = rows.rows[rows.rows.length - 1].workspace_id;
    if (rows.rows.length < 100) break;
  }

  let documents = 0;
  if (capabilities().taxInvoices) {
    // tenancy: exempt — charges still owed a document, across workspaces; each is issued for its own row's workspace.
    const owed = await withService((db) =>
      db.query<{ id: string; refunded: boolean }>(
        `select c.id, (c.refunded_agorot > coalesce((select sum(d.gross_agorot) from app.tax_documents d
                                                      where d.charge_id = c.id and d.kind = 'credit_note'), 0)) as refunded
           from app.billing_charges c
          where c.amount_agorot > 0
            and (not exists (select 1 from app.tax_documents d where d.source_ref = 'charge:' || c.id)
                 or c.refunded_agorot > coalesce((select sum(d.gross_agorot) from app.tax_documents d
                                                   where d.charge_id = c.id and d.kind = 'credit_note'), 0))
          order by c.paid_at limit 500`,
      ),
    );
    for (const c of owed.rows) {
      // Tenant predicate: the charge row's own workspace, by charge id.
      await withServiceTx(async (db) => {
        if (await issueTaxDocument(db, c.id)) documents++;
        if (c.refunded && (await settleCreditNotes(db, c.id, `backfill:${c.id}`))) documents++;
      });
    }
  }

  return { checked, repaired, unmatched, documents };
};

const applyWebhook: Handler = async (payload) => {
  const outcome = await applyPspEvent(
    payload.external_event_id as string,
    typeof payload.provider === "string" ? payload.provider : undefined,
  );
  return { outcome };
};

/**
 * Buys one block of hours off-session. FR-BIL-004
 *
 * Everything is re-checked here, because the request that asked for it may be
 * minutes old: the switch is still on, the balance is still under the line,
 * the month's cap is not reached, and there is a stored card. The charge is
 * keyed per workspace, period and block index, so a retried job — or two
 * workers — cannot charge twice; the same key reaches the ledger through the
 * payment id. A refusal turns the switch off and says so: silently retrying a
 * declined card is how customers end up with a string of failed charges.
 */
const autoRecharge: Handler = async (payload) => {
  const workspaceId = payload.workspace_id as string;
  const provider = psp();
  if (!provider.configured) return { skipped: "not_configured" };

  // Tenant predicate: workspace_id from the job payload.
  const ctx = await withService((db) =>
    db.maybe<{
      enabled: boolean;
      hours: number;
      threshold: number;
      customer_id: string | null;
      rate: number;
      currency: string;
      period: string;
      balance: number;
      blocks: number;
    }>(
      `select bp.auto_recharge_enabled as enabled, bp.auto_recharge_hours as hours,
              bp.auto_recharge_threshold_seconds as threshold,
              coalesce(bp.psp_customer_id, s.psp_customer_id) as customer_id,
              p.overage_cents_hour as rate, p.currency, app.quota_period()::text as period,
              (select coalesce(sum(l.seconds), 0) from app.quota_ledger l
                where l.workspace_id = w.id and l.period = app.quota_period()) as balance,
              (select count(*)::int from app.quota_ledger l
                where l.workspace_id = w.id and l.period = app.quota_period()
                  and l.kind = 'topup' and l.note like 'auto-recharge%') as blocks
         from app.workspaces w
         join app.plans p on p.code = w.plan_code
         join app.billing_profiles bp on bp.workspace_id = w.id
         left join app.subscriptions s on s.workspace_id = w.id
        where w.id = $1 and w.deleted_at is null`,
      [workspaceId],
    ),
  );
  if (!ctx?.enabled) return { skipped: "disabled" };
  if (Number(ctx.balance) >= Number(ctx.threshold)) return { skipped: "not_needed" };

  const disable = async (reason: string, body: string) => {
    // Tenant predicate: workspace_id from the job payload.
    await withService((db) =>
      db.query(
        `update app.billing_profiles
            set auto_recharge_enabled = false, auto_recharge_disabled_reason = $2,
                auto_recharge_changed_at = now(), updated_at = now()
          where workspace_id = $1`,
        [workspaceId, reason],
      ),
    );
    await notifyBilling(workspaceId, "billing.auto_recharge", body);
    await audit({ workspaceId, action: "billing.auto_recharge", metadata: { enabled: false, reason } });
  };

  if (ctx.blocks >= env.autoRechargeMaxPerPeriod) {
    // Tenant predicate: workspace_id from the job payload.
    const first = await withService((db) =>
      db.query(
        `insert into app.quota_alerts (workspace_id, period, kind) values ($1, $2, 'recharge_cap')
         on conflict do nothing`,
        [workspaceId, ctx.period],
      ),
    );
    if (first.rowCount > 0) await notifyBilling(workspaceId, "billing.auto_recharge", "billing.auto_recharge.cap");
    return { skipped: "cap_reached" };
  }
  if (!ctx.rate || ctx.rate <= 0) return { skipped: "no_price" };

  const card = ctx.customer_id ? await provider.defaultPaymentMethod(ctx.customer_id) : null;
  if (!ctx.customer_id || !card?.id) {
    await disable("no_card", "billing.auto_recharge.no_card");
    return { disabled: "no_card" };
  }

  const amount = ctx.rate * ctx.hours;
  const key = `auto_recharge:${workspaceId}:${ctx.period}:${ctx.blocks}`;
  let charge: { paymentRef: string; status: string };
  try {
    charge = await provider.chargeOffSession({
      customerId: ctx.customer_id,
      paymentMethodId: card.id,
      amountAgorot: amount,
      currency: ctx.currency,
      description: `${ctx.hours} שעות תמלול (חיוב אוטומטי)`,
      metadata: {
        workspace_id: workspaceId,
        kind: "auto_recharge",
        hours: String(ctx.hours),
        period: ctx.period,
        block: String(ctx.blocks),
      },
      idempotencyKey: key,
    });
  } catch (err) {
    if (err instanceof PspError && !err.isTransient) {
      await disable(err.isCardError ? "card_declined" : "charge_refused", "billing.auto_recharge.failed");
      return { disabled: err.isCardError ? "card_declined" : "charge_refused", code: err.pspCode };
    }
    throw err; // transient: the queue retries with the same key
  }
  if (charge.status !== "succeeded") {
    // Needs the cardholder (3-D Secure) — impossible off-session.
    await disable("authentication_required", "billing.auto_recharge.failed");
    return { disabled: "authentication_required", status: charge.status };
  }

  // Tenant predicate: workspace_id from the job payload.
  const applied = await withServiceTx((db) =>
    applyPaidTopup(db, {
      workspaceId,
      paymentRef: charge.paymentRef,
      amountAgorot: amount,
      currency: ctx.currency,
      hours: ctx.hours,
      kind: "auto_recharge",
      paidAt: new Date(),
    }),
  );
  if (applied.applied) {
    await notifyBilling(workspaceId, "billing.auto_recharge", "billing.auto_recharge.body");
    await audit({
      workspaceId,
      action: "billing.auto_recharge",
      metadata: { hours: ctx.hours, amount_agorot: amount, block: ctx.blocks },
    });
  }
  return { charged: amount, hours: ctx.hours, applied: applied.applied };
};

/**
 * Trial reminders, at least 48 hours before the first charge. FR-BIL-016
 *
 * The provider's trial_will_end event does the same three days out; this is
 * the net under it. Every trial ending within 72 hours without a reminder gets
 * one — so however late in that window the first hourly run lands, it is
 * still more than 48 hours before the charge for any trial of three days or
 * more (0037 holds trial_days to at least 3).
 */
const trialReminders: Handler = async () => {
  // tenancy: exempt — sweep over trialing subscriptions; each reminder is scoped to its row's workspace.
  const due = await withService((db) =>
    db.query<{ workspace_id: string }>(
      `select workspace_id from app.subscriptions
        where status = 'trialing' and trial_reminder_sent_at is null and not cancel_at_period_end
          and trial_end > now() and trial_end <= now() + interval '72 hours'
        order by trial_end limit 500`,
    ),
  );
  let sent = 0;
  for (const row of due.rows) {
    if ((await sendTrialReminder(row.workspace_id)) === "sent") sent++;
  }
  return { due: due.rows.length, sent };
};

/** Only future account deletions enqueue this; periodic reconciliation never calls it. */
const endDeletedWorkspaceBilling: Handler = async (payload) => {
  if (typeof payload.workspace_id !== "string" || !payload.workspace_id) throw new Error("Missing deleted workspace");
  const provider = psp();
  if (!provider.configured) throw new Error("Billing provider unavailable for account deletion");
  // Tenant predicate: only the workspace explicitly queued by the account deletion transaction.
  const ended = await withService((db) => cancelDeletedWorkspaceSubscription(db, provider, payload.workspace_id as string));
  if (ended) await audit({
    workspaceId: payload.workspace_id,
    action: "billing.plan_changed",
    metadata: { source: "account_deletion", status: "canceled" },
  });
  return { ended };
};

export const billingHandlers: HandlerMap = {
  [QUEUES.billingDeletedWorkspace]: { run: endDeletedWorkspaceBilling },
  [QUEUES.webhookApply]: { run: applyWebhook },
  [QUEUES.quotaRollover]: { run: rolloverQuota },
  [QUEUES.billingReconcile]: { run: reconcileBilling },
  [QUEUES.autoRecharge]: { run: autoRecharge },
  [QUEUES.billingTrials]: { run: trialReminders },
};

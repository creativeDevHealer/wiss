import "server-only";
import { requireAdmin } from "../auth";
import { audit } from "../audit";
import { lockWorkspace, withService, withServiceTx, withUser, type Db } from "../db";
import { capabilities, env } from "../env";
import { field, readJson, route } from "../http";
import { notify } from "../notify";
import { problem } from "../problem";
import { readPlan, requestAutoRecharge } from "../quota";
import { subscribedTotal } from "../plan-price-items";
import { ensurePlanPrice } from "../pspPrices";
import { psp } from "../adapters/psp";
import { email, emailConfigured, renderNoticeEmail } from "../adapters/delivery";

/**
 * Self-service subscription management, the billing profile, refunds, extra
 * seats, auto-recharge settings and Israeli tax documents.
 * FR-BIL-004, FR-BIL-012, FR-BIL-013, FR-BIL-015, FR-BIL-016, FR-TEA-008.
 *
 * The provider holds the subscription and local rows mirror it (ADR-07). These
 * endpoints ask the provider first and mirror second; the provider's webhook
 * then settles the local row in event order (billing.ts, applyPspEvent). A
 * local write made here after the provider has answered leaves updated_at
 * alone — that column is the webhook's ordering guard.
 */

export const LIVE_STATUSES = ["active", "trialing", "past_due"] as const;

export function isLive(status: string | null | undefined): boolean {
  return !!status && (LIVE_STATUSES as readonly string[]).includes(status);
}

/** FR-BIL-013: the statutory cancellation window, in days from the payment. */
export const REFUND_WINDOW_DAYS = 14;

// ---------------------------------------------------------------------------
// Money, dates, VAT
// ---------------------------------------------------------------------------

/**
 * Splits a VAT-inclusive amount. Prices are stated to consumers VAT-included,
 * so the gross is the fact and net and VAT are derived; rounding lands on the
 * net, so net + VAT is always exactly the amount charged. FR-BIL-015
 */
export function splitVat(gross: number, ratePercent = env.vatRatePercent): { net: number; vat: number } {
  const net = Math.round((gross * 100) / (100 + ratePercent));
  return { net, vat: gross - net };
}

/** The lawful cancellation fee: the lower of the percentage and the cap. FR-BIL-013 */
export function cancellationFee(amountAgorot: number): number {
  return Math.min(Math.round((amountAgorot * env.cancellationFeePercent) / 100), env.cancellationFeeCapAgorot);
}

export function formatIls(agorot: number): string {
  const shekels = agorot / 100;
  return `${shekels.toLocaleString("he-IL", {
    minimumFractionDigits: Number.isInteger(shekels) ? 0 : 2,
    maximumFractionDigits: 2,
  })}₪`;
}

/** dd.mm.yyyy on the Israeli calendar day. */
export function formatDateHe(d: Date): string {
  return new Intl.DateTimeFormat("he-IL", {
    timeZone: "Asia/Jerusalem",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(d);
}

const minuteBucket = () => Math.floor(Date.now() / 60_000);

// ---------------------------------------------------------------------------
// Lookups shared with billing.ts and the billing worker
// ---------------------------------------------------------------------------

export interface LocalSubscription {
  plan_code: string;
  psp_customer_id: string | null;
  psp_subscription_id: string | null;
  status: string;
  interval: string;
  current_period_end: Date | null;
  cancel_at_period_end: boolean;
  trial_end: Date | null;
  extra_seats: number;
  psp_base_item_id: string | null;
  psp_seat_item_id: string | null;
}

export async function currentSubscription(workspaceId: string): Promise<LocalSubscription | null> {
  return withService((db) =>
    // Tenant predicate: the caller's own workspace.
    db.maybe<LocalSubscription>(
      `select plan_code, psp_customer_id, psp_subscription_id, status, interval,
              current_period_end, cancel_at_period_end, trial_end, extra_seats,
              psp_base_item_id, psp_seat_item_id
         from app.subscriptions where workspace_id = $1`,
      [workspaceId],
    ),
  );
}

/** The provider customer that pays for a workspace, from either place it is recorded. */
export async function customerIdFor(db: Db, workspaceId: string): Promise<string | null> {
  const row = await db.maybe<{ id: string | null }>(
    `select coalesce(bp.psp_customer_id, s.psp_customer_id) as id
       from app.workspaces w
       left join app.billing_profiles bp on bp.workspace_id = w.id
       left join app.subscriptions s on s.workspace_id = w.id
      where w.id = $1`,
    [workspaceId],
  );
  return row?.id ?? null;
}

/** One card-gated trial per workspace, and none for a workspace that has subscribed before. */
export async function trialEligible(db: Db, workspaceId: string): Promise<boolean> {
  const row = await db.maybe<{ used: boolean }>(
    `select (bp.trial_used_at is not null or s.psp_subscription_id is not null) as used
       from app.workspaces w
       left join app.billing_profiles bp on bp.workspace_id = w.id
       left join app.subscriptions s on s.workspace_id = w.id
      where w.id = $1`,
    [workspaceId],
  );
  return !!row && !row.used;
}

/** Who hears about the workspace's billing: its owner and its admins. */
export async function billingRecipients(db: Db, workspaceId: string): Promise<string[]> {
  const res = await db.query<{ user_id: string }>(
    `select owner_user_id as user_id from app.workspaces where id = $1
      union
     select user_id from app.memberships
      where workspace_id = $1 and role = 'admin' and accepted_at is not null
        and revoked_at is null and user_id is not null`,
    [workspaceId],
  );
  return res.rows.map((r) => r.user_id);
}

/** An in-app billing notification to every billing recipient. Never throws. */
export async function notifyBilling(workspaceId: string, title: string, body: string): Promise<void> {
  try {
    // Tenant predicate: workspace_id = the workspace the notice is about.
    const users = await withService((db) => billingRecipients(db, workspaceId));
    for (const userId of users) await notify(userId, { kind: "billing", title, body, workspaceId });
  } catch (err) {
    console.error("[billing] notify failed", title, err instanceof Error ? err.message : err);
  }
}

// ---------------------------------------------------------------------------
// Tax documents. FR-BIL-015
// ---------------------------------------------------------------------------

interface Party {
  name: string;
  tax_id: string | null;
  address: string | null;
  email: string | null;
}

function supplier(): Party | null {
  if (!capabilities().taxInvoices) return null;
  return {
    name: env.invoiceSupplierName!,
    tax_id: env.invoiceSupplierVatId!,
    address: env.invoiceSupplierAddress!,
    email: env.invoiceSupplierEmail ?? null,
  };
}

async function customerSnapshot(db: Db, workspaceId: string): Promise<Party> {
  const row = await db.one<{ legal_name: string | null; tax_id: string | null; address: string | null; email: string | null; fallback_name: string }>(
    `select bp.legal_name, bp.tax_id, bp.address,
            coalesce(bp.invoice_email::text, u.email::text) as email,
            w.name as fallback_name
       from app.workspaces w
       join app.users u on u.id = w.owner_user_id
       left join app.billing_profiles bp on bp.workspace_id = w.id
      where w.id = $1`,
    [workspaceId],
  );
  return {
    name: row.legal_name?.trim() || row.fallback_name,
    tax_id: row.tax_id,
    address: row.address,
    email: row.email,
  };
}

/**
 * The next number in a series. The row lock taken by the update is held until
 * the issuing transaction commits, so numbers are allocated in order and a
 * rolled-back issue returns its number — sequential without gaps.
 */
async function nextNumber(db: Db, series: string): Promise<number> {
  await db.query(
    "insert into app.tax_document_series (series) values ($1) on conflict (series) do nothing",
    [series],
  );
  const row = await db.one<{ number: number }>(
    `update app.tax_document_series set next_number = next_number + 1
      where series = $1 returning next_number - 1 as number`,
    [series],
  );
  return Number(row.number);
}

interface ChargeRow {
  id: string;
  workspace_id: string;
  kind: "subscription" | "topup" | "auto_recharge";
  psp_payment_ref: string;
  description: string;
  amount_agorot: number;
  currency: string;
  hours: number | null;
  topup_period: string | null;
  paid_at: Date;
  refunded_agorot: number;
}

/**
 * Issues the tax invoice/receipt (חשבונית מס / קבלה) for a paid charge, once.
 * Returns its id, or null when the supplier's details are not configured —
 * the charge is kept and the reconcile job issues the document later.
 * Runs in the caller's transaction.
 */
export async function issueTaxDocument(db: Db, chargeId: string): Promise<string | null> {
  const from = supplier();
  if (!from) return null;
  const charge = await db.maybe<ChargeRow>("select * from app.billing_charges where id = $1 for update", [chargeId]);
  if (!charge || charge.amount_agorot <= 0) return null;

  const existing = await db.maybe<{ id: string }>(
    "select id from app.tax_documents where source_ref = $1",
    [`charge:${chargeId}`],
  );
  if (existing) return existing.id;

  const to = await customerSnapshot(db, charge.workspace_id);
  const number = await nextNumber(db, "invoice_receipt");
  const { net, vat } = splitVat(charge.amount_agorot);
  // issued_at is the moment of issue (the column default), never the payment
  // date: a document issued late — the backfill after the supplier details are
  // configured — must not be backdated ahead of lower-numbered documents. The
  // payment date is read from the charge when the document is shown.
  const doc = await db.one<{ id: string }>(
    `insert into app.tax_documents
       (workspace_id, charge_id, kind, series, number, source_ref, supplier, customer,
        description, net_agorot, vat_agorot, gross_agorot, vat_rate, currency, psp_payment_ref)
     values ($1, $2, 'invoice_receipt', 'invoice_receipt', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     returning id`,
    [
      charge.workspace_id,
      chargeId,
      number,
      `charge:${chargeId}`,
      JSON.stringify(from),
      JSON.stringify(to),
      charge.description,
      net,
      vat,
      charge.amount_agorot,
      env.vatRatePercent,
      charge.currency.toUpperCase(),
      charge.psp_payment_ref,
    ],
  );
  return doc.id;
}

/**
 * Brings a charge's credit notes (חשבונית מס זיכוי) up to what has been
 * refunded on it: one note for the difference, if there is one. Called when a
 * refund is recorded and again by the reconcile job, so a refund made before
 * the supplier details were configured still gets its note.
 */
export async function settleCreditNotes(db: Db, chargeId: string, refundRef: string): Promise<string | null> {
  const from = supplier();
  if (!from) return null;
  const charge = await db.maybe<ChargeRow>("select * from app.billing_charges where id = $1 for update", [chargeId]);
  if (!charge || charge.refunded_agorot <= 0) return null;

  const credited = await db.one<{ total: number }>(
    `select coalesce(sum(gross_agorot), 0)::int as total from app.tax_documents
      where charge_id = $1 and kind = 'credit_note'`,
    [chargeId],
  );
  const delta = charge.refunded_agorot - Number(credited.total);
  if (delta <= 0) return null;

  const invoiceId = await issueTaxDocument(db, chargeId);
  const to = await customerSnapshot(db, charge.workspace_id);
  const number = await nextNumber(db, "credit_note");
  const { net, vat } = splitVat(delta);
  // A plain insert: a conflict must roll the number allocation back with it,
  // not leave a gap in the series. The charge row lock above already makes a
  // concurrent second note for the same refund impossible.
  const doc = await db.one<{ id: string }>(
    `insert into app.tax_documents
       (workspace_id, charge_id, kind, series, number, source_ref, related_document_id, supplier, customer,
        description, net_agorot, vat_agorot, gross_agorot, vat_rate, currency, psp_payment_ref)
     values ($1, $2, 'credit_note', 'credit_note', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     returning id`,
    [
      charge.workspace_id,
      chargeId,
      number,
      `refund:${refundRef}:${charge.refunded_agorot}`,
      invoiceId,
      JSON.stringify(from),
      JSON.stringify(to),
      `זיכוי: ${charge.description}`,
      net,
      vat,
      delta,
      env.vatRatePercent,
      charge.currency.toUpperCase(),
      charge.psp_payment_ref,
    ],
  );
  return doc?.id ?? null;
}

/** Records the provider's refunded total for a charge and settles its credit notes. */
export async function recordRefund(db: Db, chargeId: string, totalRefundedAgorot: number, refundRef: string): Promise<void> {
  await db.query(
    `update app.billing_charges
        set refunded_agorot = least(amount_agorot, greatest(refunded_agorot, $2)),
            refunded_at = coalesce(refunded_at, now())
      where id = $1`,
    [chargeId, Math.max(0, Math.round(totalRefundedAgorot))],
  );
  await settleCreditNotes(db, chargeId, refundRef);
}

// ---------------------------------------------------------------------------
// Trial reminder. FR-BIL-016
// ---------------------------------------------------------------------------

/** What the first charge after a trial will be: the plan's period price plus extra seats. */
export function firstChargeAgorot(p: {
  interval: string;
  monthly_price_cents: number | null;
  annual_price_cents: number | null;
  extra_seat_cents: number | null;
  extra_seats: number;
}): number | null {
  const perMonth = p.interval === "annual" ? p.annual_price_cents : p.monthly_price_cents;
  if (perMonth === null) return null;
  const seats = (p.extra_seat_cents ?? 0) * (p.extra_seats ?? 0);
  return (perMonth + seats) * (p.interval === "annual" ? 12 : 1);
}

/**
 * The statutory reminder before a card-gated trial's first charge: the exact
 * date and amount, by email and in-app, at least 48 hours ahead (the hourly
 * sweep looks 72 hours out; the provider's trial_will_end event fires three
 * days before). Sent once per trial end; a changed trial end sends again.
 *
 * Sent directly rather than through notify()'s optional email: a user who has
 * turned billing emails off must still receive this one.
 */
export async function sendTrialReminder(
  workspaceId: string,
): Promise<"sent" | "not_due" | "already_sent" | "cancelled" | "email_not_configured"> {
  // Tenant predicate: workspace_id = the trialing workspace.
  const row = await withService((db) =>
    db.maybe<{
      trial_end: Date;
      trial_reminder_sent_at: Date | null;
      status: string;
      cancel_at_period_end: boolean;
      interval: string;
      extra_seats: number;
      psp_subscription_id: string | null;
      display_name: string;
      monthly_price_cents: number | null;
      annual_price_cents: number | null;
      extra_seat_cents: number | null;
      to_email: string;
    }>(
      `select s.trial_end, s.trial_reminder_sent_at, s.status, s.cancel_at_period_end, s.interval, s.extra_seats,
              s.psp_subscription_id, p.display_name, p.monthly_price_cents, p.annual_price_cents,
              p.extra_seat_cents, coalesce(bp.invoice_email::text, u.email::text) as to_email
         from app.subscriptions s
         join app.plans p on p.code = s.plan_code
         join app.workspaces w on w.id = s.workspace_id
         join app.users u on u.id = w.owner_user_id
         left join app.billing_profiles bp on bp.workspace_id = s.workspace_id
        where s.workspace_id = $1`,
      [workspaceId],
    ),
  );
  if (!row || row.status !== "trialing" || !row.trial_end || row.trial_end.getTime() <= Date.now()) return "not_due";
  if (row.trial_reminder_sent_at) return "already_sent";
  // Cancelled during the trial: nothing will be charged, and a notice saying
  // otherwise would be false.
  if (row.cancel_at_period_end) return "cancelled";

  // Existing subscribers retain their contracted price after catalogue changes.
  // A failed provider read must not send a reminder using the new public price.
  const remote = row.psp_subscription_id ? await psp().getSubscription(row.psp_subscription_id) : null;
  if (remote?.cancelAtPeriodEnd) return "cancelled";
  if (remote && remote.status !== "trialing") return "not_due";
  const amount = row.psp_subscription_id ? (remote ? subscribedTotal(remote.items) : null) : firstChargeAgorot(row);
  if (row.psp_subscription_id && amount === null) throw new Error("Subscription price unavailable for trial reminder");
  const date = formatDateHe(row.trial_end);
  const amountText = amount === null ? "המחיר של התוכנית" : formatIls(amount);
  const cadence = row.interval === "annual" ? "מדי שנה" : "מדי חודש";
  const manageUrl = `${env.appUrl}/settings?tab=billing`;
  const subject = `תקופת הניסיון מסתיימת ב־${date}`;
  const text =
    `שלום,\n\nתקופת הניסיון של ${row.display_name} מסתיימת ב־${date}. ` +
    `באותו יום יחויב אמצעי התשלום השמור ב־${amountText} (כולל מע״מ), ומאז ${cadence}.\n\n` +
    `לא רוצים להמשיך? אפשר לבטל עד מועד החיוב, ולא יחויב דבר: ${manageUrl}\n`;
  const { html } = renderNoticeEmail({
    title: subject,
    lines: [
      "שלום,",
      `תקופת הניסיון של ${row.display_name} מסתיימת ב־${date}. ` +
        `באותו יום יחויב אמצעי התשלום השמור ב־${amountText} (כולל מע״מ), ומאז ${cadence}.`,
      "לא רוצים להמשיך? אפשר לבטל עד מועד החיוב, ולא יחויב דבר.",
    ],
    cta: { label: "לניהול המנוי", url: manageUrl },
    rtl: true,
    footer: { text: "" },
  });

  // The trial end is in the key, so a retry cannot send twice and a new trial end sends anew.
  const key = `trial-reminder:${row.psp_subscription_id ?? workspaceId}:${row.trial_end.toISOString()}`;
  if (emailConfigured()) {
    // Transactional and statutory: no List-Unsubscribe — this is not a message
    // the recipient can opt out of while a charge is scheduled. A send failure
    // throws before the row is marked, so the next hourly sweep tries again.
    await email().send({ to: row.to_email, subject, html, text, idempotencyKey: key, tags: { kind: "trial_reminder" } });
  } else {
    // Loud, and not marked sent: the statutory email has not gone, so the
    // hourly sweep keeps trying (and logging) until email is configured.
    console.error("[billing] trial reminder email not sent: email is not configured", { workspaceId });
    return "email_not_configured";
  }

  // Tenant predicate: workspace_id = the trialing workspace.
  const marked = await withService((db) =>
    db.query(
      `update app.subscriptions set trial_reminder_sent_at = now()
        where workspace_id = $1 and trial_reminder_sent_at is null and trial_end = $2`,
      [workspaceId, row.trial_end],
    ),
  );
  if (marked.rowCount > 0) await notifyBilling(workspaceId, "billing.trial_ending", "billing.trial_ending.body");
  return "sent";
}

// ---------------------------------------------------------------------------
// GET /billing/subscription — what is being paid for, and until when.
// ---------------------------------------------------------------------------
export const GET_subscription = route(async ({ principal }) => {
  const sub = await currentSubscription(principal.workspaceId);
  // Tenant predicate: the caller's own workspace.
  const eligible = await withService((db) => trialEligible(db, principal.workspaceId));
  let recurringAmount: number | null = null;
  if (sub?.psp_subscription_id && isLive(sub.status) && psp().configured) {
    try {
      // Provider ID comes from this workspace's subscription; no client-supplied ID.
      const remote = await psp().getSubscription(sub.psp_subscription_id);
      if (remote) recurringAmount = subscribedTotal(remote.items);
    } catch {
      // An unavailable price stays unknown, never replaced by the current catalogue.
      console.warn("[billing] subscribed amount temporarily unavailable");
    }
  }
  return {
    plan_code: principal.planCode,
    is_admin: principal.role === "admin",
    subscription: sub
      ? {
          plan_code: sub.plan_code,
          status: sub.status,
          interval: sub.interval,
          current_period_end: sub.current_period_end,
          cancel_at_period_end: sub.cancel_at_period_end,
          trial_end: sub.trial_end,
          extra_seats: sub.extra_seats,
          has_billing_account: !!sub.psp_customer_id,
          recurring_amount_agorot: recurringAmount,
        }
      : null,
    trial_eligible: eligible,
    billing_configured: psp().configured,
    tax_invoices_configured: capabilities().taxInvoices,
    vat_rate_percent: env.vatRatePercent,
    refund_window_days: REFUND_WINDOW_DAYS,
    cancellation_fee: { percent: env.cancellationFeePercent, cap_agorot: env.cancellationFeeCapAgorot },
  };
});

/**
 * POST /billing/cancel — FR-BIL-012. Future charges stop now; what was paid
 * for stays until the end of the paid period (or the trial), and it can be
 * resumed until then. At period end the provider ends the subscription and
 * its webhook moves the workspace to Free.
 */
export const POST_cancel = route(
  async ({ principal }) => {
    requireAdmin(principal);
    const sub = await currentSubscription(principal.workspaceId);
    if (!sub?.psp_subscription_id || !isLive(sub.status)) throw problem.notFound("subscription");

    const accessUntil = (s: { currentPeriodEnd: number | null; trialEnd: number | null } | null) =>
      s?.trialEnd && s.trialEnd * 1000 > Date.now()
        ? new Date(s.trialEnd * 1000)
        : s?.currentPeriodEnd
          ? new Date(s.currentPeriodEnd * 1000)
          : (sub.trial_end ?? sub.current_period_end);

    if (sub.cancel_at_period_end) {
      return { cancel_at_period_end: true, access_until: sub.trial_end ?? sub.current_period_end };
    }
    const remote = await psp().updateSubscription(
      sub.psp_subscription_id,
      { cancelAtPeriodEnd: true },
      // Per minute: a cancel after a resume is a new request, not a replay of the first.
      `cancel:${sub.psp_subscription_id}:${minuteBucket()}`,
    );
    // Tenant predicate: the caller's workspace (admin only).
    await withService((db) =>
      db.query("update app.subscriptions set cancel_at_period_end = true where workspace_id = $1", [
        principal.workspaceId,
      ]),
    );
    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "billing.plan_changed",
      metadata: { cancel_at_period_end: true, status: sub.status },
    });
    return { cancel_at_period_end: true, access_until: accessUntil(remote), trialing: sub.status === "trialing" };
  },
  { idempotent: true },
);

/** POST /billing/resume — undoes a pending cancellation before the period ends. */
export const POST_resume = route(
  async ({ principal }) => {
    requireAdmin(principal);
    const sub = await currentSubscription(principal.workspaceId);
    if (!sub?.psp_subscription_id || !isLive(sub.status)) throw problem.notFound("subscription");

    await psp().updateSubscription(
      sub.psp_subscription_id,
      { cancelAtPeriodEnd: false },
      `resume:${sub.psp_subscription_id}:${minuteBucket()}`,
    );
    // Tenant predicate: the caller's workspace (admin only).
    await withService((db) =>
      db.query("update app.subscriptions set cancel_at_period_end = false where workspace_id = $1", [
        principal.workspaceId,
      ]),
    );
    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "billing.plan_changed",
      metadata: { cancel_at_period_end: false },
    });
    return { cancel_at_period_end: false };
  },
  { idempotent: true },
);

/**
 * POST /billing/portal — the provider's hosted page for cards and billing
 * details. Card entry stays on the provider's page (FR-BIL-014).
 */
export const POST_portal = route(async ({ principal }) => {
  requireAdmin(principal);
  // Tenant predicate: the caller's own workspace.
  const customerId = await withService((db) => customerIdFor(db, principal.workspaceId));
  if (!customerId) {
    throw problem.conflict("There is no billing account yet — make a purchase first.", { code: "no_billing_account" });
  }
  return psp().createPortalSession(customerId, `${env.appUrl}/settings?tab=billing`);
});

/** GET /billing/payment-method — the stored card an auto-recharge would use. */
export const GET_paymentMethod = route(async ({ principal }) => {
  requireAdmin(principal);
  const provider = psp();
  if (!provider.configured) return { configured: false, card: null };
  // Tenant predicate: the caller's own workspace.
  const customerId = await withService((db) => customerIdFor(db, principal.workspaceId));
  if (!customerId) return { configured: true, card: null };
  const card = await provider.defaultPaymentMethod(customerId);
  return {
    configured: true,
    card: card
      ? { brand: card.brand, last4: card.last4, exp_month: card.expMonth, exp_year: card.expYear }
      : null,
  };
});

// ---------------------------------------------------------------------------
// Billing profile — the customer details a tax invoice names. FR-BIL-015
// ---------------------------------------------------------------------------
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export const GET_profile = route(async ({ principal }) => {
  requireAdmin(principal);
  return withUser(principal.userId, async (db) => {
    const row = await db.maybe<{ legal_name: string | null; tax_id: string | null; address: string | null; invoice_email: string | null }>(
      "select legal_name, tax_id, address, invoice_email::text as invoice_email from app.billing_profiles where workspace_id = $1",
      [principal.workspaceId],
    );
    return {
      legal_name: row?.legal_name ?? "",
      tax_id: row?.tax_id ?? "",
      address: row?.address ?? "",
      invoice_email: row?.invoice_email ?? "",
    };
  });
});

export const PUT_profile = route(
  async ({ principal, request }) => {
    requireAdmin(principal);
    const body = await readJson(request);
    const legalName = field.optionalString(body, "legal_name", { max: 200 }) || null;
    const address = field.optionalString(body, "address", { max: 300 }) || null;
    const rawTax = field.optionalString(body, "tax_id", { max: 20 });
    const taxId = rawTax ? rawTax.replace(/\D/g, "") : null;
    if (taxId !== null && taxId !== "" && !/^[0-9]{5,9}$/.test(taxId)) {
      throw problem.validation("tax_id must be 5–9 digits (ח.פ / ע.מ / ת.ז).", { field: "tax_id" });
    }
    const invoiceEmail = field.optionalString(body, "invoice_email", { max: 200 }) || null;
    if (invoiceEmail && !EMAIL_RE.test(invoiceEmail)) {
      throw problem.validation("invoice_email is not a valid address.", { field: "invoice_email" });
    }

    await withUser(principal.userId, (db) =>
      db.query(
        `insert into app.billing_profiles (workspace_id, legal_name, tax_id, address, invoice_email, updated_at)
         values ($1, $2, $3, $4, $5, now())
         on conflict (workspace_id) do update
           set legal_name = excluded.legal_name, tax_id = excluded.tax_id,
               address = excluded.address, invoice_email = excluded.invoice_email,
               updated_at = now()`,
        [principal.workspaceId, legalName, taxId || null, address, invoiceEmail],
      ),
    );
    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "billing.profile_changed",
      metadata: { fields: ["legal_name", "tax_id", "address", "invoice_email"] },
    });
    return { legal_name: legalName ?? "", tax_id: taxId ?? "", address: address ?? "", invoice_email: invoiceEmail ?? "" };
  },
  { idempotent: true },
);

// ---------------------------------------------------------------------------
// Auto-recharge. FR-BIL-004 — off by default, needs a stored card, can be
// switched off at any time. The charge itself is the billing worker's.
// ---------------------------------------------------------------------------
async function autoRechargeState(db: Db, workspaceId: string) {
  const row = await db.one<{
    enabled: boolean | null;
    hours: number | null;
    threshold: number | null;
    disabled_reason: string | null;
    rate: number;
  }>(
    `select bp.auto_recharge_enabled as enabled, bp.auto_recharge_hours as hours,
            bp.auto_recharge_threshold_seconds as threshold, bp.auto_recharge_disabled_reason as disabled_reason,
            p.overage_cents_hour as rate
       from app.workspaces w
       join app.plans p on p.code = w.plan_code
       left join app.billing_profiles bp on bp.workspace_id = w.id
      where w.id = $1`,
    [workspaceId],
  );
  const hours = row.hours ?? 5;
  return {
    enabled: !!row.enabled,
    hours,
    threshold_seconds: row.threshold ?? 1800,
    disabled_reason: row.disabled_reason,
    price_per_hour_agorot: row.rate,
    block_price_agorot: row.rate * hours,
    max_per_period: env.autoRechargeMaxPerPeriod,
  };
}

export const GET_autoRecharge = route(async ({ principal }) => {
  requireAdmin(principal);
  return withUser(principal.userId, (db) => autoRechargeState(db, principal.workspaceId));
});

export const PUT_autoRecharge = route(
  async ({ principal, request }) => {
    requireAdmin(principal);
    const body = await readJson(request);
    if (typeof body.enabled !== "boolean") throw problem.validation("enabled is required.", { field: "enabled" });
    const enabled = body.enabled;
    const hours = body.hours === undefined ? null : field.int(body, "hours", { min: 1, max: 50 });
    const thresholdMinutes =
      body.threshold_minutes === undefined ? null : field.int(body, "threshold_minutes", { min: 0, max: 600 });

    if (enabled) {
      const provider = psp();
      if (!provider.configured) throw problem.notConfigured("Billing (STRIPE_SECRET_KEY)");
      // Tenant predicate: the caller's own workspace.
      const customerId = await withService((db) => customerIdFor(db, principal.workspaceId));
      const card = customerId ? await provider.defaultPaymentMethod(customerId) : null;
      if (!card) {
        throw problem.conflict("Auto-recharge needs a stored card.", { code: "card_required" });
      }
    }

    const state = await withUser(principal.userId, async (db) => {
      await db.query(
        `insert into app.billing_profiles
           (workspace_id, auto_recharge_enabled, auto_recharge_hours, auto_recharge_threshold_seconds,
            auto_recharge_disabled_reason, auto_recharge_changed_at, updated_at)
         values ($1, $2, coalesce($3, 5), coalesce($4, 1800), null, now(), now())
         on conflict (workspace_id) do update
           set auto_recharge_enabled = excluded.auto_recharge_enabled,
               auto_recharge_hours = coalesce($3, app.billing_profiles.auto_recharge_hours),
               auto_recharge_threshold_seconds = coalesce($4, app.billing_profiles.auto_recharge_threshold_seconds),
               auto_recharge_disabled_reason = null,
               auto_recharge_changed_at = now(),
               updated_at = now()`,
        [principal.workspaceId, enabled, hours, thresholdMinutes === null ? null : thresholdMinutes * 60],
      );
      return autoRechargeState(db, principal.workspaceId);
    });
    if (state.enabled && state.price_per_hour_agorot <= 0) {
      throw problem.conflict("This plan has no price for additional hours.", { code: "price_unavailable" });
    }

    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "billing.auto_recharge",
      metadata: { enabled, hours: state.hours, threshold_seconds: state.threshold_seconds },
    });
    // Switched on while already under the line: act now, not at the next meeting.
    if (enabled) await requestAutoRecharge(principal.workspaceId, "low");
    return state;
  },
  { idempotent: true },
);

// ---------------------------------------------------------------------------
// Tax documents: list, one, and the legacy /billing/invoices name for the list.
// ---------------------------------------------------------------------------
export const GET_taxDocuments = route(async ({ principal }) => {
  requireAdmin(principal);
  return withUser(principal.userId, async (db) => {
    const docs = await db.query(
      `select id, kind, series, number, issued_at, description, net_agorot, vat_agorot,
              gross_agorot, currency, charge_id
         from app.tax_documents where workspace_id = $1
        order by issued_at desc, number desc limit 100`,
      [principal.workspaceId],
    );
    const pending = await db.one<{ count: number }>(
      `select count(*)::int as count from app.billing_charges c
        where c.workspace_id = $1 and c.amount_agorot > 0
          and not exists (select 1 from app.tax_documents d where d.source_ref = 'charge:' || c.id)`,
      [principal.workspaceId],
    );
    return { data: docs.rows, pending: pending.count, configured: capabilities().taxInvoices };
  });
});

export const GET_invoices = GET_taxDocuments;

export const GET_taxDocument = route(async ({ principal, params }) => {
  requireAdmin(principal);
  const id = params.id ?? "";
  if (!/^[0-9A-Z]{26}$/.test(id)) throw problem.notFound("document");
  return withUser(principal.userId, async (db) => {
    const doc = await db.maybe<Record<string, unknown>>(
      `select d.id, d.kind, d.series, d.number, d.issued_at, d.supplier, d.customer, d.description,
              d.net_agorot, d.vat_agorot, d.gross_agorot, d.vat_rate::float as vat_rate, d.currency,
              d.psp_payment_ref, r.number as related_number, c.kind as charge_kind, c.hours,
              c.paid_at
         from app.tax_documents d
         join app.billing_charges c on c.id = d.charge_id
         left join app.tax_documents r on r.id = d.related_document_id
        where d.id = $1 and d.workspace_id = $2`,
      [id, principal.workspaceId],
    );
    if (!doc) throw problem.notFound("document");
    return doc;
  });
});

// ---------------------------------------------------------------------------
// Refunds. FR-BIL-013 — within 14 days of *any* purchase, per charge, less
// the lawful fee.
//
// The first paid web subscription charge has a 14-day full-refund guarantee,
// including after use, with no cancellation fee. Later subscription payments
// retain the existing cancellation terms. A subscription refund ends the
// subscription at once: a cancelled transaction does not run to period
// end. A top-up is refunded for the hours not yet used in its month — those
// hours are then taken off the balance — less the fee (never below zero).
// Unused hours are counted as the top-up's first, which is the reading most
// favourable to the customer; counsel may prefer another.
// ---------------------------------------------------------------------------
export async function refundQuote(db: Db, c: ChargeRow, now = Date.now()) {
  const windowEnds = new Date(new Date(c.paid_at).getTime() + REFUND_WINDOW_DAYS * 86_400_000);
  const base = {
    window_ends_at: windowEnds.toISOString(),
    fee_agorot: 0,
    refund_agorot: 0,
    unused_seconds: null as number | null,
  };
  if (c.refunded_agorot > 0) return { ...base, refundable: false, reason: "already_refunded" };
  if (now > windowEnds.getTime()) return { ...base, refundable: false, reason: "window_closed" };
  const fee = cancellationFee(c.amount_agorot);

  if (c.kind === "subscription") {
    // Include refunded charges: cancelling and subscribing again must not
    // restart the first-payment guarantee. Only positive paid subscription
    // charges count; trial invoices, top-ups and renewals do not qualify.
    // Tenant predicate: the same workspace as the already-authorised charge.
    const first = await db.maybe<{ id: string }>(
      `select id from app.billing_charges
        where workspace_id = $1 and kind = 'subscription' and amount_agorot > 0
        order by paid_at asc, id asc limit 1`,
      [c.workspace_id],
    );
    const fullRefund = first?.id === c.id;
    const applicableFee = fullRefund ? 0 : fee;
    const refund = Math.max(0, c.amount_agorot - applicableFee);
    return {
      ...base,
      refundable: refund > 0,
      reason: refund > 0 ? null : "nothing_to_refund",
      fee_agorot: applicableFee,
      refund_agorot: refund,
    };
  }

  const purchased = (c.hours ?? 0) * 3600;
  if (!purchased || !c.topup_period) return { ...base, refundable: false, reason: "nothing_to_refund" };
  const bal = await db.one<{ balance: number }>(
    `select coalesce(sum(seconds), 0) as balance from app.quota_ledger
      where workspace_id = $1 and period = $2`,
    [c.workspace_id, c.topup_period],
  );
  const unused = Math.min(purchased, Math.max(0, Number(bal.balance)));
  const gross = Math.round((c.amount_agorot * unused) / purchased);
  const f = Math.min(fee, gross);
  const refund = gross - f;
  return {
    ...base,
    refundable: refund > 0,
    reason: refund > 0 ? null : "hours_used",
    fee_agorot: f,
    refund_agorot: refund,
    unused_seconds: unused,
  };
}

/** GET /billing/charges — paid purchases, each with what cancelling it would refund now. */
export const GET_charges = route(async ({ principal }) => {
  requireAdmin(principal);
  // Tenant predicate: workspace_id = the caller's workspace (admin only).
  return withService(async (db) => {
    const charges = await db.query<ChargeRow>(
      `select * from app.billing_charges where workspace_id = $1 order by paid_at desc limit 50`,
      [principal.workspaceId],
    );
    const data = [];
    for (const c of charges.rows) {
      const q = await refundQuote(db, c);
      data.push({
        id: c.id,
        kind: c.kind,
        description: c.description,
        amount_agorot: c.amount_agorot,
        refunded_agorot: c.refunded_agorot,
        hours: c.hours,
        paid_at: c.paid_at,
        ...q,
      });
    }
    return { data, refund_window_days: REFUND_WINDOW_DAYS };
  });
});

/**
 * POST /billing/refund {charge_id?} — cancels one purchase within the window.
 * Without charge_id, the most recent subscription payment (the old contract).
 */
export const POST_refund = route(
  async ({ principal, request }) => {
    requireAdmin(principal);
    const body = await readJson(request);
    const chargeId = field.optionalString(body, "charge_id", { max: 40 }) ?? null;

    // Tenant predicate: workspace_id = the caller's workspace (admin only).
    const { charge, quote } = await withServiceTx(async (db) => {
      await lockWorkspace(db, principal.workspaceId);
      const charge = chargeId
        ? await db.maybe<ChargeRow>(
            "select * from app.billing_charges where id = $1 and workspace_id = $2",
            [chargeId, principal.workspaceId],
          )
        : await db.maybe<ChargeRow>(
            `select * from app.billing_charges where workspace_id = $1 and kind = 'subscription'
              order by paid_at desc limit 1`,
            [principal.workspaceId],
          );
      if (!charge) throw problem.conflict("There is no payment to refund.", { code: "nothing_to_refund" });
      const quote = await refundQuote(db, charge);
      if (!quote.refundable) {
        throw problem.conflict("This payment cannot be cancelled for a refund.", {
          code: quote.reason === "window_closed" ? "refund_window_closed" : quote.reason,
          window_ends_at: quote.window_ends_at,
        });
      }
      return { charge, quote };
    });

    const refund = await psp().refund({
      paymentRef: charge.psp_payment_ref,
      amountAgorot: quote.refund_agorot,
      metadata: { workspace_id: principal.workspaceId, charge_id: charge.id },
      // One refund per charge, however many times the button is pressed.
      idempotencyKey: `refund:${charge.id}`,
    });

    // Tenant predicate: workspace_id = the caller's workspace (admin only).
    await withServiceTx(async (db) => {
      await recordRefund(db, charge.id, refund.amountAgorot, refund.id);
      if (charge.kind !== "subscription" && quote.unused_seconds && charge.topup_period) {
        // The refunded hours leave the balance of the month they were bought for.
        await db.query(
          `insert into app.quota_ledger (workspace_id, period, kind, seconds, note, source_ref)
           values ($1, $2, 'adjust', $3, $4, $5)
           on conflict do nothing`,
          [
            principal.workspaceId,
            charge.topup_period,
            -quote.unused_seconds,
            `refund of ${charge.psp_payment_ref}`,
            `refund:${charge.id}`,
          ],
        );
      }
    });

    let subscriptionEnded = false;
    if (charge.kind === "subscription") {
      const sub = await currentSubscription(principal.workspaceId);
      if (sub?.psp_subscription_id && isLive(sub.status)) {
        await psp().cancelSubscriptionNow(sub.psp_subscription_id, `cancel-now:${sub.psp_subscription_id}`);
        // Tenant predicate: the caller's workspace (admin only). The provider
        // has confirmed; its deleted event will arrive and find this state.
        await withServiceTx(async (db) => {
          await db.query(
            "update app.subscriptions set status = 'canceled', cancel_at_period_end = false where workspace_id = $1",
            [principal.workspaceId],
          );
          await db.query(
            `update app.workspaces
                set plan_code = 'trial', seat_limit = (select seats_included from app.plans where code = 'trial')
              where id = $1`,
            [principal.workspaceId],
          );
        });
        subscriptionEnded = true;
      }
    }

    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "billing.refunded",
      metadata: {
        charge: charge.id,
        kind: charge.kind,
        refunded_agorot: refund.amountAgorot,
        fee_agorot: quote.fee_agorot,
        hours_removed: quote.unused_seconds ? quote.unused_seconds / 3600 : 0,
      },
    });
    return {
      refunded_agorot: refund.amountAgorot,
      fee_agorot: quote.fee_agorot,
      subscription_ended: subscriptionEnded,
      hours_removed: quote.unused_seconds ? Math.round((quote.unused_seconds / 3600) * 10) / 10 : 0,
    };
  },
  { idempotent: true },
);

// ---------------------------------------------------------------------------
// POST /billing/seats {count} — extra seats beyond the plan's included ones.
// C7, FR-TEA-008. `count` is the total number of extra seats wanted. The
// subscription's seat item is added, resized or removed at the provider (the
// prorated difference is invoiced now on the stored card), then mirrored.
// ---------------------------------------------------------------------------
export const POST_seats = route(
  async ({ principal, request }) => {
    requireAdmin(principal);
    const body = await readJson(request);
    const count = field.int(body, "count", { min: 0, max: 490 });

    const sub = await currentSubscription(principal.workspaceId);
    if (!sub?.psp_subscription_id || !isLive(sub.status)) {
      throw problem.conflict("Extra seats are added to a paid subscription; choose a plan first.", {
        code: "subscription_required",
        upgrade_url: "/pricing",
      });
    }
    const provider = psp();
    if (!provider.configured) throw problem.notConfigured("Billing (STRIPE_SECRET_KEY)");

    // Tenant predicate: plan by code (reference data); memberships by the caller's workspace.
    const ctx = await withService(async (db) => {
      const plan = await readPlan(db, sub.plan_code);
      const used = await db.one<{ count: number }>(
        `select count(*)::int as count from app.memberships
          where workspace_id = $1 and revoked_at is null`,
        [principal.workspaceId],
      );
      return { plan, used: used.count };
    });

    if (ctx.plan.extra_seat_cents === null) {
      throw problem.conflict("This plan does not sell extra seats.", { code: "seats_not_available" });
    }
    const seatPrice = await ensurePlanPrice(ctx.plan, sub.interval === "annual" ? "seat_annual" : "seat_monthly");
    if (!seatPrice) {
      throw problem.conflict(`Plan ${sub.plan_code} has no ${sub.interval} seat price at the payment provider.`, {
        code: "psp_price_missing",
      });
    }
    if (ctx.plan.seats_included + count < ctx.used) {
      throw problem.conflict("More people hold seats than that would allow.", {
        code: "seats_in_use",
        seats_used: ctx.used,
        seats_included: ctx.plan.seats_included,
      });
    }

    const seatLimit = Math.min(500, ctx.plan.seats_included + count);
    if (count === sub.extra_seats) {
      return { extra_seats: count, seat_limit: seatLimit, seats_included: ctx.plan.seats_included, seat_price_agorot: ctx.plan.extra_seat_cents, interval: sub.interval };
    }

    const items = sub.psp_seat_item_id
      ? [count === 0 ? { id: sub.psp_seat_item_id, deleted: true } : { id: sub.psp_seat_item_id, quantity: count }]
      : [{ priceId: seatPrice, quantity: count }];
    const remote = await provider.updateSubscription(
      sub.psp_subscription_id,
      { items, proration: "always_invoice" },
      `seats:${sub.psp_subscription_id}:${count}:${minuteBucket()}`,
    );
    const seatItem = remote.items.find((i) => i.priceId === seatPrice) ?? null;

    // Tenant predicate: the caller's workspace (admin only).
    await withServiceTx(async (db) => {
      await db.query(
        "update app.subscriptions set extra_seats = $2, psp_seat_item_id = $3 where workspace_id = $1",
        [principal.workspaceId, count, count === 0 ? null : seatItem?.id ?? null],
      );
      await db.query("update app.workspaces set seat_limit = $2 where id = $1", [principal.workspaceId, seatLimit]);
    });
    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "billing.seats_changed",
      metadata: { from: sub.extra_seats, to: count, seat_limit: seatLimit },
    });
    return {
      extra_seats: count,
      seat_limit: seatLimit,
      seats_included: ctx.plan.seats_included,
      seat_price_agorot: ctx.plan.extra_seat_cents,
      interval: sub.interval,
    };
  },
  { idempotent: true },
);

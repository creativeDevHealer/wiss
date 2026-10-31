import "server-only";
import { DEFAULT_BILLING_CYCLE, billingCycleFromQuery } from "../../billing-cycle";
import { NextResponse } from "next/server";
import { withUser, withService, withServiceTx, type Db } from "../db";
import { route, publicRoute, readJson, field, clientIp } from "../http";
import { problem } from "../problem";
import { requireAdmin } from "../auth";
import { audit } from "../audit";
import { recordFunnel, recordFunnelInTx } from "../funnel";
import { queueMetaConversionInTx } from "../metaCapi";
import {
  consentEntry,
  recordTermsConsent,
  shownPlanName,
  switchConsentEntry,
  termsRequiredAtCheckout,
} from "../billing-consent";
import { log } from "../log";
import { resolveMirroredPlan } from "../plan-resolution";
import { ensureGrant, listPublicPlans, readQuota, topUp, type Plan } from "../quota";
import { env, capabilities } from "../env";
import { readPublicPlanPreview } from "../public-plan-preview";
import { enqueueNow, QUEUES } from "../jobs";
import { recordNullPrice } from "../metrics";
import { classifyItems } from "../plan-price-items";
import { ensurePlanPrice } from "../pspPrices";
import { psp, pspName, type PspEvent, type PspSubscription } from "../adapters/psp";
import {
  customerIdFor,
  formatDateHe,
  formatIls,
  isLive,
  issueTaxDocument,
  notifyBilling,
  recordRefund,
  sendTrialReminder,
  splitVat,
  trialEligible,
} from "./subscription";

export { verifyStripeSignature } from "../adapters/psp";

/** Plans, quota, checkout, top-ups and the payment provider's webhook. §14, §16.2 */

// ---------------------------------------------------------------------------
// GET /plans — public. C6: the one source every price, hour and seat on
// screen is rendered from.
//
// §16.2: "Omits, and never zero-fills, a plan with a null price." [FR-BIL-011]
// A plan whose price did not resolve is returned with `price_unavailable: true`
// and no numeric field at all, so a client that forgets to check cannot render
// a zero. Free's 0/0 is a resolved price and is returned as such.
// ---------------------------------------------------------------------------
const GET_databasePlans = publicRoute(async () => {
  // tenancy: exempt — the public plan catalogue, reference data.
  const plans = await withService((db) => listPublicPlans(db));
  return {
    data: plans.map((plan) => {
      const resolved = plan.monthly_price_cents !== null && plan.annual_price_cents !== null;
      // §19.3 pages on this: a public plan without a price is a catalogue fault.
      if (!resolved) recordNullPrice(plan.code);
      return {
        code: plan.code,
        display_name: plan.display_name,
        currency: plan.currency,
        quota_seconds: plan.quota_seconds,
        // A plan metered in meetings (the trial, 0043); null = hours only.
        quota_meetings: plan.quota_meetings ?? null,
        seats_included: plan.seats_included,
        extra_seat_cents: plan.extra_seat_cents,
        overage_cents_hour: plan.overage_cents_hour,
        max_session_seconds: plan.max_session_seconds,
        features: plan.features,
        trial_days: plan.trial_days ?? null,
        sort_order: plan.sort_order,
        is_free: resolved && plan.monthly_price_cents === 0 && plan.annual_price_cents === 0,
        ...(resolved
          ? {
              monthly_price_cents: plan.monthly_price_cents,
              annual_price_cents: plan.annual_price_cents,
              price_unavailable: false,
            }
          : { price_unavailable: true }),
      };
    }),
  };
});

/** A credential-free local design preview reads the real public catalogue.
 * Production and configured development always use their own database. Only
 * an anonymous GET is forwarded; no incoming cookies, headers or query data.
 */
export const GET_plans: typeof GET_databasePlans = async (request, context) => {
  if (env.nodeEnv === "development" && !capabilities().database) {
    return readPublicPlanPreview();
  }
  return GET_databasePlans(request, context);
};

/** GET /billing/quota — the persistent display of FR-BIL-005, with its reset instant. */
export const GET_quota = route(async ({ principal }) =>
  withUser(principal.userId, async (db) => {
    const state = await readQuota(db, principal.workspaceId);
    const plan = await db.one<{ max_session_seconds: number; code: string }>(
      `select p.max_session_seconds, p.code
         from app.workspaces w join app.plans p on p.code = w.plan_code
        where w.id = $1`,
      [principal.workspaceId],
    );
    // Admin-readable only (0038); a member simply sees it as off.
    const recharge = await db.maybe<{ enabled: boolean }>(
      "select auto_recharge_enabled as enabled from app.billing_profiles where workspace_id = $1",
      [principal.workspaceId],
    );
    return {
      ...state,
      plan_code: plan.code,
      max_session_seconds: plan.max_session_seconds,
      auto_recharge_enabled: !!recharge?.enabled,
    };
  }),
);

// ---------------------------------------------------------------------------
// Checkout. §14, FR-BIL-010, -011, -014, -016
// ---------------------------------------------------------------------------

type Interval = "monthly" | "annual";

interface Quote {
  plan: Plan;
  interval: Interval;
  mode: "new" | "change";
  blocked: null | "price_unavailable" | "free_plan" | "current_plan" | "not_configured" | "psp_price_missing";
  perMonth: number | null;
  periodCharge: number | null;
  trialEnd: Date | null;
  firstChargeAt: Date;
  renewsAt: Date;
  saving: { percent: number; agorot_per_year: number } | null;
  subscription: { psp_subscription_id: string | null; plan_code: string; interval: string } | null;
  /**
   * A change from a running trial to a plan that offers none (Pro trial to
   * Business): the trial ends and the full price is charged today, rather
   * than the new plan inheriting free days it never offered.
   */
  endsTrial: boolean;
}

function addInterval(d: Date, interval: Interval): Date {
  const next = new Date(d);
  if (interval === "annual") next.setUTCFullYear(next.getUTCFullYear() + 1);
  else next.setUTCMonth(next.getUTCMonth() + 1);
  return next;
}

/**
 * What a checkout would charge, and when — computed on the server from the
 * plan row checkout charges from, so the page states what is charged. The
 * trial end is an exact instant (FR-BIL-016): the same one is sent to the
 * provider and printed beside its card form.
 */
async function buildQuote(workspaceId: string, planCode: string, interval: Interval): Promise<Quote> {
  const now = new Date();
  // Tenant predicate: plan by code (reference data); subscription and trial state by the caller's workspace.
  return withService(async (db) => {
    const plan = await db.maybe<Plan>("select * from app.plans where code = $1", [planCode]);
    if (!plan || !plan.is_public) throw problem.notFound("plan");
    const sub = await db.maybe<{ psp_subscription_id: string | null; plan_code: string; interval: string; status: string }>(
      "select psp_subscription_id, plan_code, interval, status from app.subscriptions where workspace_id = $1",
      [workspaceId],
    );
    const live = !!sub?.psp_subscription_id && isLive(sub.status);
    const eligible = !live && (await trialEligible(db, workspaceId));

    const perMonth = interval === "annual" ? plan.annual_price_cents : plan.monthly_price_cents;
    const periodCharge = perMonth === null ? null : perMonth * (interval === "annual" ? 12 : 1);
    const trialEnd = !live && eligible && plan.trial_days ? new Date(now.getTime() + plan.trial_days * 86_400_000) : null;
    const endsTrial = live && sub!.status === "trialing" && !plan.trial_days;
    const firstChargeAt = trialEnd ?? now;
    const saving =
      plan.monthly_price_cents && plan.annual_price_cents !== null && plan.annual_price_cents < plan.monthly_price_cents
        ? {
            percent: Math.round((1 - plan.annual_price_cents / plan.monthly_price_cents) * 100),
            agorot_per_year: (plan.monthly_price_cents - plan.annual_price_cents) * 12,
          }
        : null;

    const blocked: Quote["blocked"] =
      perMonth === null
        ? "price_unavailable"
        : perMonth === 0
          ? "free_plan"
          : live && sub!.plan_code === plan.code && sub!.interval === interval
            ? "current_plan"
            : !psp().configured
              ? "not_configured"
              : null;

    return {
      plan,
      interval,
      mode: live ? "change" : "new",
      blocked,
      perMonth,
      periodCharge,
      trialEnd,
      firstChargeAt,
      renewsAt: addInterval(firstChargeAt, interval),
      saving,
      subscription: live ? { psp_subscription_id: sub!.psp_subscription_id, plan_code: sub!.plan_code, interval: sub!.interval } : null,
      endsTrial,
    };
  });
}

function quoteJson(q: Quote) {
  const vat = q.periodCharge === null ? null : splitVat(q.periodCharge);
  return {
    plan_code: q.plan.code,
    display_name: q.plan.display_name,
    interval: q.interval,
    mode: q.mode,
    blocked: q.blocked,
    per_month_agorot: q.perMonth,
    period_charge_agorot: q.periodCharge,
    // A change to a running subscription is prorated by the provider; its
    // exact figure is not known here, and is not guessed. Ending a trial is
    // not prorated: the whole period is charged today.
    charge_today_agorot: q.endsTrial ? q.periodCharge : q.mode === "change" ? null : q.trialEnd ? 0 : q.periodCharge,
    first_charge_at: q.firstChargeAt.toISOString(),
    first_charge_agorot: q.endsTrial ? q.periodCharge : q.mode === "change" ? null : q.periodCharge,
    ends_trial: q.endsTrial,
    renews_at: q.renewsAt.toISOString(),
    trial_days: q.trialEnd ? q.plan.trial_days : null,
    trial_end: q.trialEnd?.toISOString() ?? null,
    vat_rate_percent: env.vatRatePercent,
    net_agorot: vat?.net ?? null,
    vat_agorot: vat?.vat ?? null,
    saving: q.saving,
    quota_seconds: q.plan.quota_seconds,
    seats_included: q.plan.seats_included,
    max_session_seconds: q.plan.max_session_seconds,
    overage_cents_hour: q.plan.overage_cents_hour,
  };
}

/** GET /billing/checkout/quote?plan_code=&interval= — the exact charge and its date, before the card. */
export const GET_checkoutQuote = route(async ({ principal, url }) => {
  const planCode = url.searchParams.get("plan_code") ?? "";
  if (!planCode || planCode.length > 40) throw problem.validation("plan_code is required.", { field: "plan_code" });
  const interval: Interval = billingCycleFromQuery(url.searchParams.get("interval"));
  const quote = await buildQuote(principal.workspaceId, planCode, interval);
  if (quote.blocked === "price_unavailable") recordNullPrice(quote.plan.code);
  return quoteJson(quote);
});

/** The sentence printed beside the provider's pay button: exact amount and date. */
function submitMessage(q: Quote): string | null {
  if (q.periodCharge === null) return null;
  const amount = formatIls(q.periodCharge);
  const cadence = q.interval === "annual" ? "מדי שנה" : "מדי חודש";
  return q.trialEnd
    ? `תקופת ניסיון עד ${formatDateHe(q.trialEnd)}. החיוב הראשון: ${amount} (כולל מע״מ) ב־${formatDateHe(q.trialEnd)}, ואחר כך ${cadence}. ביטול עד אז — בלי חיוב.`
    : `יחויב היום: ${amount} (כולל מע״מ). החיוב הבא: ${formatDateHe(q.renewsAt)}, ואחר כך ${cadence}.`;
}

/**
 * This site's own payment form (the provider's card fields and wallet buttons
 * inside it) when the browser can load the provider's script — a publishable
 * key is configured and the client did not ask for the hosted page, as it does
 * when an ad blocker stops that script — and the provider's hosted page
 * otherwise. Either way the webhook applies the result. The return path is
 * where a payment method that leaves the page (a bank redirect) comes back to:
 * the page the form was opened on (`return_path`), or the fallback given here.
 * It has to be set on the session — Stripe refuses a returnUrl passed to
 * confirm() when the session already has one.
 */
function checkoutPage(hosted: boolean, fallbackPath: string, body: Record<string, unknown>) {
  if (hosted || !env.pspPublishableKey) return {};
  return { embedded: { returnUrl: `${env.appUrl}${returnPath(body) ?? fallbackPath}` } };
}

/**
 * The client's `return_path`, only when it stays on this site: a path from the
 * root, not "//host" or "/\host" (both read as another origin), and short.
 */
export function returnPath(body: Record<string, unknown>): string | null {
  const path = body.return_path;
  if (typeof path !== "string" || path.length > 300) return null;
  return /^\/(?![/\\])[^\s\\]*$/.test(path) ? path : null;
}

/** The response fields that let the browser open whichever page was made. */
function checkoutHandoff(checkout: { id: string; url: string | null; clientSecret: string | null }) {
  return {
    checkout_id: checkout.id,
    url: checkout.url,
    client_secret: checkout.clientSecret,
    // Public by design; sent with the secret so the page needs no build-time key.
    publishable_key: checkout.clientSecret ? env.pspPublishableKey ?? null : null,
  };
}

/**
 * POST /billing/checkout — hands off to the provider's card form, or, for a
 * workspace already subscribed, swaps the plan on its subscription (one
 * subscription per workspace; a second checkout would bill twice).
 *
 * Subscription state is owned by the provider and mirrored locally [ADR-07], so
 * a new checkout deliberately does not change the plan here: the webhook does.
 *
 * Spec §14, the terms (billing-consent.ts): a plan switch and the hosted page
 * are the committing press, so the request must carry `accepted_terms` and the
 * acceptance is stamped on it. A checkout for this site's payment form is only
 * opened — it carries no acceptance, and its pay press records the consent
 * through POST /billing/checkout/consent before the form confirms.
 */
export const POST_checkout = route(
  async ({ principal, request }) => {
    requireAdmin(principal);
    const body = await readJson(request);
    const planCode = field.string(body, "plan_code", { max: 40 });
    const interval = field.enum(body, "interval", ["monthly", "annual"] as const, DEFAULT_BILLING_CYCLE);
    const hosted = field.bool(body, "hosted", false);

    const q = await buildQuote(principal.workspaceId, planCode, interval);
    // Enforced here, not only by the screen, so no client can skip it.
    const termsRequired = termsRequiredAtCheckout({ hosted, publishableKey: !!env.pspPublishableKey, change: q.mode === "change" });
    if (termsRequired && body.accepted_terms !== true) {
      throw problem.validation("The terms must be accepted before checkout.", { field: "accepted_terms" });
    }
    if (q.blocked === "price_unavailable") {
      // Checkout is blocked, loudly. Never a zero, never a hidden card.
      throw problem.conflict("The price for this plan could not be resolved; checkout is blocked.", {
        plan_code: planCode,
        interval,
        code: "price_unavailable",
      });
    }
    if (q.blocked === "free_plan") {
      throw problem.conflict("Free needs no checkout; cancelling the subscription moves the workspace to it.", {
        code: "free_plan",
      });
    }
    if (q.blocked === "current_plan") {
      throw problem.conflict("This is already the workspace's plan.", { code: "current_plan" });
    }
    if (q.blocked === "not_configured") throw problem.notConfigured("Billing (STRIPE_SECRET_KEY)");
    // Created at the processor from the plan's own amount the first time it is needed.
    const priceId = await ensurePlanPrice(q.plan, interval);
    if (!priceId) {
      throw problem.conflict(`Plan ${planCode} has no ${interval} price configured at the payment provider.`, {
        code: "psp_price_missing",
      });
    }

    const requestedAt = new Date().toISOString();
    // An acceptance only where this request is the accepting press: a checkout
    // opened for the payment form has had nothing accepted yet.
    const metadata: Record<string, string> = {
      workspace_id: principal.workspaceId,
      plan_code: planCode,
      interval,
      ...(termsRequired ? { terms_accepted_at: requestedAt } : {}),
    };

    if (q.mode === "change" && q.subscription?.psp_subscription_id) {
      return changePlan(
        {
          workspaceId: principal.workspaceId,
          userId: principal.userId,
          ip: clientIp(request),
          userAgent: request.headers.get("user-agent"),
        },
        q,
        priceId,
        metadata,
        body.locale === "en" ? "en" : "he",
      );
    }

    // One customer per workspace, created before the first checkout, so that a
    // second tab's checkout is the same customer's and can be seen and stopped:
    // two paid checkouts would be two live subscriptions, and two trials.
    const provider = psp();
    // Tenant predicate: the caller's own workspace.
    let customerId = await withService((db) => customerIdFor(db, principal.workspaceId));
    if (!customerId) {
      customerId = await provider.createCustomer({
        email: principal.email,
        metadata: { workspace_id: principal.workspaceId },
        idempotencyKey: `customer:${principal.workspaceId}`,
      });
      const created = customerId;
      // Tenant predicate: the caller's own workspace.
      await withService((db) => rememberCustomer(db, principal.workspaceId, created));
    }
    // The local mirror lags the processor until its webhook lands; the
    // processor is asked directly.
    if ((await provider.liveSubscriptionIds(customerId)).length > 0) {
      throw problem.conflict("This workspace already has a subscription; it will appear here in a moment.", {
        code: "subscription_exists",
      });
    }
    await provider.expireOpenCheckouts(customerId);
    const checkout = await provider.createSubscriptionCheckout({
      ...checkoutPage(hosted, "/settings?tab=billing&checkout=success", body),
      priceId,
      customerId,
      customerEmail: principal.email,
      trialEnd: q.trialEnd ? Math.floor(q.trialEnd.getTime() / 1000) : null,
      successUrl: `${env.appUrl}/settings?tab=billing&checkout=success`,
      cancelUrl: `${env.appUrl}/pricing?checkout=cancelled`,
      clientReferenceId: principal.workspaceId,
      metadata,
      submitMessage: submitMessage(q),
      // Keyed to this request's own parameters (the trial end and request
      // time differ on every request): Stripe refuses a reused key whose
      // parameters changed. A checkout session is only a page; no subscription
      // exists until it is paid, and the route's idempotency covers retries.
      idempotencyKey: `checkout:${principal.workspaceId}:${planCode}:${interval}:${requestedAt}`,
    });
    // [growth] The workspace's first payment page, once (unique index); the
    // dialog re-requests a checkout on every open, which must not recount.
    await recordFunnel({
      event: "checkout_opened",
      userId: principal.userId,
      workspaceId: principal.workspaceId,
      meta: { plan: planCode, interval, trial: !!q.trialEnd },
    });
    return { ...checkoutHandoff(checkout), ...quoteJson(q) };
  },
  { idempotent: true },
);

/**
 * POST /billing/checkout/consent {session_id, plan_code, interval, button,
 * locale} — the pay press in this site's payment form, recorded as consent to
 * the terms (§14) before the form confirms the payment. The row is the record,
 * so a failed write is an error: the form then does not confirm.
 */
export const POST_checkoutConsent = route(
  async ({ principal, request }) => {
    requireAdmin(principal);
    const body = await readJson(request);
    const entry = consentEntry(
      {
        workspaceId: principal.workspaceId,
        userId: principal.userId,
        ip: clientIp(request),
        userAgent: request.headers.get("user-agent"),
      },
      body,
      new Date(),
    );
    return recordTermsConsent(entry);
  },
  // Every press is its own consent; a replayed answer would be a record not written.
  { idempotent: false },
);

/**
 * POST /billing/sync — reads the workspace's live subscription from the
 * provider and mirrors it now, as the reconcile sweep does, for this workspace
 * only. The payment dialog calls it the moment a payment succeeds: the webhook
 * waits on the job queue (40 s in production on 14 October), and every screen
 * re-read the old plan in the meantime and kept it — a paid Pro trial showed
 * Free. The webhook that lands later finds nothing left to change.
 */
export const POST_billingSync = route(async ({ principal }) => {
  const unchanged = { synced: false, plan_code: principal.planCode };
  const provider = psp();
  if (!provider.configured) return unchanged;
  // Tenant predicate: the caller's own workspace.
  const customerId = await withService((db) => customerIdFor(db, principal.workspaceId));
  if (!customerId) return unchanged;
  const [id] = await provider.liveSubscriptionIds(customerId);
  const sub = id ? await provider.getSubscription(id) : null;
  // Only a subscription that names this workspace, or names none.
  if (!sub || (sub.metadata.workspace_id && sub.metadata.workspace_id !== principal.workspaceId)) return unchanged;
  // Tenant predicate: the caller's own workspace; the provider's subscription for its customer.
  const r = await withServiceTx((db) => mirrorSubscription(db, principal.workspaceId, sub, new Date(), { force: true }));
  if (r.planChanged) {
    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "billing.plan_changed",
      metadata: { from: r.planFrom, to: r.planTo, source: "sync" },
    });
    // The webhook would have said it; applied here, it will find nothing to say.
    await notifyBilling(principal.workspaceId, "billing.plan_changed", "billing.plan_changed.body");
  }
  return { synced: true, plan_code: r.planTo ?? principal.planCode };
});

type SwitchItem = { id?: string; priceId?: string; quantity?: number; deleted?: boolean };

/**
 * The items a plan switch sets on the running subscription — the plan's
 * price, and the extra seats kept, resized or dropped — after checking the
 * new plan holds everyone who has a seat.
 */
async function planSwitch(
  workspaceId: string,
  q: Quote,
  priceId: string,
): Promise<{ remote: PspSubscription; items: SwitchItem[]; dropsItems: boolean; endsTrial: boolean }> {
  const provider = psp();
  const remote = await provider.getSubscription(q.subscription!.psp_subscription_id!);
  if (!remote || !isLive(remote.status)) {
    throw problem.conflict("The subscription could not be found at the payment provider.", { code: "subscription_missing" });
  }

  // tenancy: exempt — plan reference data looked up by provider price id; memberships by the caller's workspace below.
  const { classified, used } = await withService(async (db) => ({
    classified: await classifyItems(db, remote.items),
    used: (
      await db.one<{ count: number }>(
        // Tenant predicate: memberships of the caller's workspace.
        "select count(*)::int as count from app.memberships where workspace_id = $1 and revoked_at is null",
        [workspaceId],
      )
    ).count,
  }));

  const seatPrice = classified.seat
    ? await ensurePlanPrice(q.plan, q.interval === "annual" ? "seat_annual" : "seat_monthly")
    : null;
  const keepSeats = classified.seat && q.plan.extra_seat_cents !== null && seatPrice ? classified.seat.quantity : 0;
  if (q.plan.seats_included + keepSeats < used) {
    throw problem.conflict("More people hold seats than that plan allows.", {
      code: "seats_in_use",
      seats_used: used,
      seats_included: q.plan.seats_included,
    });
  }

  const base = classified.base ?? remote.items[0];
  const items: SwitchItem[] = [{ id: base.id, priceId }];
  if (classified.seat) {
    items.push(
      keepSeats > 0
        ? { id: classified.seat.id, priceId: seatPrice!, quantity: keepSeats }
        : { id: classified.seat.id, deleted: true },
    );
  }
  return { remote, items, dropsItems: items.some((i) => i.deleted), endsTrial: endsTrialNow(remote, q.plan) };
}

/**
 * Whether this switch ends a running trial (and so charges the full price
 * today): the provider's subscription is trialing and the new plan offers no
 * trial. Read from the provider's own status, never from the mirror — on
 * 14 October a failed switch payment had marked the mirror past_due, the next
 * switch skipped `trial_end=now`, and Business was applied inside the Pro
 * trial with nothing charged, on a card with no funds.
 */
export function endsTrialNow(remote: { status: string }, plan: { trial_days: number | null }): boolean {
  return remote.status === "trialing" && !plan.trial_days;
}

/**
 * POST /billing/switch/preview {plan_code, interval} — before a workspace that
 * already pays switches: what the switch charges today (the provider's own
 * preview of the invoice it would make) and the card it would be charged to,
 * so the dialog asks for that card's CVC exactly when money is taken.
 */
export const POST_switchPreview = route(
  async ({ principal, request }) => {
    requireAdmin(principal);
    const body = await readJson(request);
    const planCode = field.string(body, "plan_code", { max: 40 });
    const interval = field.enum(body, "interval", ["monthly", "annual"] as const, DEFAULT_BILLING_CYCLE);
    const q = await buildQuote(principal.workspaceId, planCode, interval);
    if (q.mode !== "change" || !q.subscription?.psp_subscription_id || q.blocked) {
      throw problem.conflict("This is not a switch of a running subscription.", { code: "not_a_switch" });
    }
    const priceId = await ensurePlanPrice(q.plan, interval);
    if (!priceId) {
      throw problem.conflict(`Plan ${planCode} has no ${interval} price configured at the payment provider.`, {
        code: "psp_price_missing",
      });
    }
    const provider = psp();
    const { remote, items, endsTrial } = await planSwitch(principal.workspaceId, q, priceId);
    const [preview, card] = await Promise.all([
      provider.previewSubscriptionChange({
        subscriptionId: remote.id,
        items,
        endTrialNow: endsTrial,
        prorationDate: Math.floor(Date.now() / 1000),
      }),
      provider.subscriptionCard(remote.id),
    ]);
    return {
      charge_agorot: preview.amountDue,
      currency: preview.currency,
      card: card ? { brand: card.brand, last4: card.last4, exp_month: card.expMonth, exp_year: card.expYear } : null,
      // Public by design: the dialog builds the CVC field with it.
      publishable_key: env.pspPublishableKey ?? null,
    };
  },
  { idempotent: false },
);

/**
 * Switches the plan on the running subscription. The press that calls this is
 * the consent (§14): it is recorded first, strictly.
 *
 * Paid or nothing — the plan never changes before its money is collected:
 *
 * - A switch that charges nothing today (a downgrade that only credits) is
 *   applied at once.
 * - A switch that charges is made as a pending update (pending_if_incomplete):
 *   the provider invoices it and the new items apply only when that invoice
 *   is paid. Its immediate attempt is on-session, at this press. When it does
 *   not complete — Radar blocked it (the 14 October switch), or the bank asks
 *   for 3-D Secure — nothing changes, and the answer carries the invoice's
 *   PaymentIntent for the browser to confirm with the card's re-entered CVC
 *   and the bank's challenge. Paid there, the update applies and POST
 *   /billing/sync mirrors it.
 *
 * A pending update takes no metadata, so the mirror reads the plan from the
 * billed price (plan-resolution.ts), never from metadata that would still name
 * the old plan.
 */
async function changePlan(
  who: { workspaceId: string; userId: string; ip: string | null; userAgent: string | null },
  q: Quote,
  priceId: string,
  metadata: Record<string, string>,
  locale: "he" | "en",
) {
  const { workspaceId, userId } = who;
  const provider = psp();
  const { remote, items, dropsItems, endsTrial } = await planSwitch(workspaceId, q, priceId);

  // The press is the consent: no record, no switch.
  const acceptedAt = new Date();
  await recordTermsConsent(
    switchConsentEntry(
      who,
      {
        subscriptionId: remote.id,
        planCode: q.plan.code,
        planName: shownPlanName(q.plan.code, q.plan.display_name, locale),
        interval: q.interval,
        locale,
      },
      acceptedAt,
    ),
  );

  const prorationDate = Math.floor(acceptedAt.getTime() / 1000);
  let due: number | null = null;
  try {
    due = (await provider.previewSubscriptionChange({ subscriptionId: remote.id, items, endTrialNow: endsTrial, prorationDate }))
      .amountDue;
  } catch (err) {
    // Unknown is treated as a charge: the pending path never grants unpaid.
    log.warn("plan switch preview failed", { workspace_id: workspaceId, err: err instanceof Error ? err.message : String(err) });
  }

  const applied = async (updated: PspSubscription) => {
    // Tenant predicate: the caller's workspace (admin only); the provider has confirmed the change.
    const mirrored = await withServiceTx((db) => mirrorSubscription(db, workspaceId, updated, new Date(), { force: true }));
    await audit({
      actorUserId: userId,
      workspaceId,
      action: "billing.plan_changed",
      metadata: { from: q.subscription!.plan_code, to: q.plan.code, interval: q.interval, source: "change" },
    });
    if (mirrored.planChanged) await notifyBilling(workspaceId, "billing.plan_changed", "billing.plan_changed.body");
    return { updated: true, plan_code: q.plan.code, interval: q.interval };
  };

  // Ending a trial always charges the full price; a preview of nothing then is
  // not trusted, and the switch goes the paid-or-nothing way below.
  if (due === 0 && !endsTrial) {
    // Nothing to collect today. error_if_incomplete still guards it: should
    // the invoice need paying after all, the request fails and nothing changes.
    const updated = await provider.updateSubscription(
      remote.id,
      { items, metadata, proration: "always_invoice", endTrialNow: endsTrial, paymentBehavior: "error_if_incomplete" },
      `plan:${remote.id}:${q.plan.code}:${q.interval}:${acceptedAt.toISOString()}`,
    );
    return applied(updated);
  }

  if (dropsItems) {
    // A pending update cannot remove an item, and this one charges.
    throw problem.conflict("This switch has to be made by support.", { code: "switch_unsupported" });
  }
  const change = await provider.requestSubscriptionChange(
    remote.id,
    {
      items: items.map((i) => ({ id: i.id!, priceId: i.priceId, quantity: i.quantity })),
      endTrialNow: endsTrial,
      prorationDate,
    },
    `plan:${remote.id}:${q.plan.code}:${q.interval}:${acceptedAt.toISOString()}`,
  );
  if (!change.pending) return applied(change.subscription);

  const pay = change.payment;
  return {
    pending: true,
    plan_code: q.plan.code,
    interval: q.interval,
    // Public by design: the browser confirms the payment with it.
    publishable_key: env.pspPublishableKey ?? null,
    payment: {
      client_secret: pay?.clientSecret ?? null,
      payment_method: pay?.paymentMethodId ?? null,
      intent_status: pay?.intentStatus ?? null,
      hosted_invoice_url: pay?.hostedInvoiceUrl ?? null,
      // Why the automatic attempt did not complete, for the wording if the
      // confirmation fails the same way.
      error_code: pay?.errorCode ?? null,
      decline_code: pay?.declineCode ?? null,
      outcome: pay?.outcomeType ?? null,
    },
  };
}

// ---------------------------------------------------------------------------
// POST /billing/topup — buy hours for this calendar month. FR-BIL-003
// ---------------------------------------------------------------------------
export const POST_topup = route(
  async ({ principal, request }) => {
    requireAdmin(principal);
    const body = await readJson(request);
    const hours = field.int(body, "hours", { min: 1, max: 500 });
    const hosted = field.bool(body, "hosted", false);

    const provider = psp();
    if (!provider.configured) throw problem.notConfigured("Billing (STRIPE_SECRET_KEY)");

    // Tenant predicate: w.id = the caller's workspace.
    const ctx = await withService((db) =>
      db.one<{ rate: number; currency: string; period: string; resets_at: Date; customer_id: string | null }>(
        `select p.overage_cents_hour as rate, p.currency, app.quota_period()::text as period,
                (date_trunc('month', now() at time zone 'Asia/Jerusalem') + interval '1 month')
                  at time zone 'Asia/Jerusalem' as resets_at,
                coalesce(bp.psp_customer_id, s.psp_customer_id) as customer_id
           from app.workspaces w
           join app.plans p on p.code = w.plan_code
           left join app.billing_profiles bp on bp.workspace_id = w.id
           left join app.subscriptions s on s.workspace_id = w.id
          where w.id = $1`,
        [principal.workspaceId],
      ),
    );
    if (!ctx.rate || ctx.rate <= 0) {
      throw problem.conflict("This plan has no price for additional hours.", { code: "price_unavailable" });
    }

    // The last Israeli calendar day the hours count — stated on the hosted
    // page itself, before the card is charged (FR-BIL-003).
    const lastDay = formatDateHe(new Date(new Date(ctx.resets_at).getTime() - 1000));
    const checkout = await provider.createPaymentCheckout({
      ...checkoutPage(hosted, "/settings?tab=billing&topup=success", body),
      unitAmountAgorot: ctx.rate,
      quantity: hours,
      currency: ctx.currency,
      productName: `${hours} שעות תמלול נוספות`,
      description: `תקפות עד ${lastDay} בלבד (סוף החודש הקלנדרי). המחיר כולל מע״מ.`,
      customerId: ctx.customer_id,
      customerEmail: principal.email,
      saveCard: true,
      successUrl: `${env.appUrl}/settings?tab=billing&topup=success`,
      cancelUrl: `${env.appUrl}/settings?tab=billing`,
      clientReferenceId: principal.workspaceId,
      metadata: {
        workspace_id: principal.workspaceId,
        kind: "topup",
        topup_hours: String(hours),
        hours: String(hours),
        period: ctx.period,
      },
      submitMessage: `השעות תקפות עד ${lastDay} ואינן עוברות לחודש הבא, גם אם לא נוצלו.`,
      // The page kind is part of the request, so it is part of the key.
      idempotencyKey: `topup:${principal.workspaceId}:${hours}:${hosted ? "hosted" : "elements"}:${Math.floor(Date.now() / 60_000)}`,
    });

    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "billing.topup",
      metadata: { hours, stage: "checkout" },
    });
    return {
      ...checkoutHandoff(checkout),
      amount_agorot: ctx.rate * hours,
      expires_at: new Date(ctx.resets_at).toISOString(),
    };
  },
  { idempotent: true },
);

// ---------------------------------------------------------------------------
// Applying what the provider reports
// ---------------------------------------------------------------------------

/**
 * A paid block of hours: the charge row, the ledger top-up and its tax
 * document, in the caller's transaction. Idempotent by the payment id — the
 * checkout event, the payment event and the auto-recharge worker can all
 * report the same payment, and it lands once.
 */
export async function applyPaidTopup(
  db: Db,
  p: {
    workspaceId: string;
    paymentRef: string;
    amountAgorot: number;
    currency: string;
    hours: number;
    kind: "topup" | "auto_recharge";
    paidAt: Date;
  },
): Promise<{ applied: boolean; chargeId: string | null }> {
  const description =
    p.kind === "auto_recharge" ? `${p.hours} שעות תמלול (חיוב אוטומטי)` : `${p.hours} שעות תמלול נוספות`;
  const inserted = await db.maybe<{ id: string }>(
    `insert into app.billing_charges
       (workspace_id, kind, psp_payment_ref, description, amount_agorot, currency, hours, topup_period, paid_at)
     values ($1, $2, $3, $4, $5, $6, $7, app.quota_period(), $8)
     on conflict (psp_payment_ref) do nothing
     returning id`,
    [p.workspaceId, p.kind, p.paymentRef, description, p.amountAgorot, p.currency.toUpperCase(), p.hours, p.paidAt],
  );
  if (!inserted) return { applied: false, chargeId: null };
  await topUp(
    db,
    p.workspaceId,
    p.hours * 3600,
    `${p.kind === "auto_recharge" ? "auto-recharge" : "topup"} ${p.paymentRef}`,
    { sourceRef: `pay:${p.paymentRef}` },
  );
  await issueTaxDocument(db, inserted.id);
  return { applied: true, chargeId: inserted.id };
}

/** Remembers the provider customer that pays for a workspace. */
async function rememberCustomer(db: Db, workspaceId: string, customerId: string): Promise<void> {
  await db.query(
    `insert into app.billing_profiles (workspace_id, psp_customer_id)
     select $1, $2
      where not exists (select 1 from app.billing_profiles where psp_customer_id = $2 and workspace_id <> $1)
     on conflict (workspace_id) do update
       set psp_customer_id = coalesce(app.billing_profiles.psp_customer_id, excluded.psp_customer_id)`,
    [workspaceId, customerId],
  );
}

/**
 * Mirrors the provider's subscription onto the workspace. §14.5
 *
 * The one path every source of subscription state goes through — webhook,
 * plan change, reconcile — so they cannot disagree about what a status means:
 *
 *   trialing / active / past_due   the plan's entitlements, its seats plus any
 *                                  extra seats, and this month's grant topped
 *                                  up to the plan (a mid-month upgrade gets the
 *                                  difference at once)
 *   canceled / unpaid / expired    Free — the floor, not a loss of access
 *   incomplete                     nothing yet; the first payment is pending
 *
 * An event older than the state already held is ignored (occurred_at order,
 * not arrival order), and an event about a subscription the workspace no
 * longer holds cannot overwrite its current one. `force` — a fresh read from
 * the provider, or a change it just confirmed — skips the age check.
 */
export async function mirrorSubscription(
  db: Db,
  workspaceId: string,
  sub: PspSubscription,
  occurredAt: Date,
  opts: { force?: boolean } = {},
): Promise<{ applied: boolean; changed: boolean; planChanged: boolean; planFrom: string | null; planTo: string | null }> {
  const skipped = { applied: false, changed: false, planChanged: false, planFrom: null, planTo: null };
  const existing = await db.maybe<{
    plan_code: string;
    psp_subscription_id: string | null;
    status: string;
    interval: string;
    current_period_end: Date | null;
    cancel_at_period_end: boolean;
    extra_seats: number;
    updated_at: Date;
  }>(
    `select plan_code, psp_subscription_id, status, interval, current_period_end,
            cancel_at_period_end, extra_seats, updated_at
       from app.subscriptions where workspace_id = $1 for update`,
    [workspaceId],
  );
  const live = isLive(sub.status);
  if (existing?.psp_subscription_id && sub.id && existing.psp_subscription_id !== sub.id && !live) return skipped;
  if (!opts.force && existing && existing.updated_at.getTime() >= occurredAt.getTime()) return skipped;

  const items = await classifyItems(db, sub.items);
  // The billed price first: a paid switch's metadata still names the old plan.
  const resolved = resolveMirroredPlan({ billed: items.base, metadata: sub.metadata, existing: existing ?? null });
  const planCode = resolved.planCode;
  const plan = planCode
    ? await db.maybe<{ code: string }>("select code from app.plans where code = $1", [planCode])
    : null;
  if (!plan) {
    console.error("[billing] subscription names no known plan", { workspaceId, subscription: sub.id });
    return skipped;
  }
  const interval = resolved.interval;
  const extraSeats = items.seat?.quantity ?? 0;
  const periodEnd = sub.currentPeriodEnd ? new Date(sub.currentPeriodEnd * 1000) : existing?.current_period_end ?? null;
  const trialEnd = sub.trialEnd ? new Date(sub.trialEnd * 1000) : null;

  const changed =
    !existing ||
    existing.status !== sub.status ||
    existing.plan_code !== plan.code ||
    existing.interval !== interval ||
    existing.cancel_at_period_end !== sub.cancelAtPeriodEnd ||
    existing.extra_seats !== extraSeats ||
    existing.psp_subscription_id !== sub.id ||
    (existing.current_period_end?.getTime() ?? 0) !== (periodEnd?.getTime() ?? 0);

  await db.query(
    `insert into app.subscriptions
       (workspace_id, plan_code, psp_customer_id, psp_subscription_id, status, interval,
        current_period_end, cancel_at_period_end, trial_end, extra_seats,
        psp_base_item_id, psp_seat_item_id, updated_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     on conflict (workspace_id) do update
       set plan_code = excluded.plan_code,
           psp_customer_id = coalesce(excluded.psp_customer_id, app.subscriptions.psp_customer_id),
           psp_subscription_id = excluded.psp_subscription_id,
           status = excluded.status,
           interval = excluded.interval,
           current_period_end = excluded.current_period_end,
           cancel_at_period_end = excluded.cancel_at_period_end,
           -- A new trial end is a new reminder to send.
           trial_reminder_sent_at = case when app.subscriptions.trial_end is distinct from excluded.trial_end
                                         then null else app.subscriptions.trial_reminder_sent_at end,
           trial_end = excluded.trial_end,
           extra_seats = excluded.extra_seats,
           psp_base_item_id = excluded.psp_base_item_id,
           psp_seat_item_id = excluded.psp_seat_item_id,
           updated_at = excluded.updated_at`,
    [
      workspaceId,
      plan.code,
      sub.customerId,
      sub.id || null,
      sub.status,
      interval,
      periodEnd,
      sub.cancelAtPeriodEnd,
      trialEnd,
      extraSeats,
      items.base?.id ?? sub.items[0]?.id ?? null,
      items.seat?.id ?? null,
      occurredAt,
    ],
  );

  // A subscription that ends falls back to the trial (0043), the entry plan.
  const target = live ? plan.code : sub.status === "incomplete" ? null : "trial";
  let planFrom: string | null = null;
  let planTo: string | null = null;
  if (target) {
    const ws = await db.one<{ plan_code: string }>("select plan_code from app.workspaces where id = $1 for update", [
      workspaceId,
    ]);
    await db.query(
      `update app.workspaces
          set plan_code = $2,
              seat_limit = least(500, greatest(1, (select seats_included from app.plans where code = $2) + $3))
        where id = $1`,
      [workspaceId, target, live ? extraSeats : 0],
    );
    if (live) await ensureGrant(db, workspaceId);
    if (ws.plan_code !== target) {
      planFrom = ws.plan_code;
      planTo = target;
    }
  }
  if (trialEnd) {
    await db.query(
      `insert into app.billing_profiles (workspace_id, trial_used_at) values ($1, now())
       on conflict (workspace_id) do update
         set trial_used_at = coalesce(app.billing_profiles.trial_used_at, now())`,
      [workspaceId],
    );
  }
  if (sub.customerId) await rememberCustomer(db, workspaceId, sub.customerId);
  return { applied: true, changed: changed || planTo !== null, planChanged: planTo !== null, planFrom, planTo };
}

/** The workspace a provider subscription belongs to: its metadata, else the ids we stored. */
export async function resolveWorkspaceForSubscription(db: Db, sub: PspSubscription): Promise<string | null> {
  return resolveWorkspace(db, {
    metadataWorkspace: sub.metadata.workspace_id ?? null,
    subscriptionId: sub.id || null,
    customerId: sub.customerId,
    paymentRef: null,
  });
}

async function resolveWorkspace(
  db: Db,
  ids: { metadataWorkspace: string | null; subscriptionId: string | null; customerId: string | null; paymentRef: string | null },
): Promise<string | null> {
  if (ids.metadataWorkspace && /^[0-9A-Z]{26}$/.test(ids.metadataWorkspace)) {
    const ws = await db.maybe<{ id: string }>("select id from app.workspaces where id = $1", [ids.metadataWorkspace]);
    if (ws) return ws.id;
  }
  if (ids.subscriptionId || ids.customerId) {
    const found = await db.maybe<{ workspace_id: string }>(
      // Tenant predicate: the tenant is resolved from provider ids we stored.
      `select workspace_id from app.subscriptions
        where ($1::text is not null and psp_subscription_id = $1)
           or ($2::text is not null and psp_customer_id = $2)
       union all
       select workspace_id from app.billing_profiles
        where $2::text is not null and psp_customer_id = $2
       limit 1`,
      [ids.subscriptionId, ids.customerId],
    );
    if (found) return found.workspace_id;
  }
  if (ids.paymentRef) {
    const charge = await db.maybe<{ workspace_id: string }>(
      "select workspace_id from app.billing_charges where psp_payment_ref = $1",
      [ids.paymentRef],
    );
    if (charge) return charge.workspace_id;
  }
  return null;
}

function idsOf(event: PspEvent) {
  switch (event.type) {
    case "checkout.completed":
      return {
        metadataWorkspace: event.metadata.workspace_id ?? event.clientReferenceId,
        subscriptionId: event.subscriptionId,
        customerId: event.customerId,
        paymentRef: event.paymentRef,
      };
    case "subscription.changed":
    case "subscription.deleted":
    case "subscription.trial_will_end":
      return {
        metadataWorkspace: event.subscription.metadata.workspace_id ?? null,
        subscriptionId: event.subscription.id || null,
        customerId: event.subscription.customerId,
        paymentRef: null,
      };
    case "invoice.paid":
    case "invoice.payment_failed":
      return {
        metadataWorkspace: event.metadata.workspace_id ?? null,
        subscriptionId: event.subscriptionId,
        customerId: event.customerId,
        paymentRef: null,
      };
    case "payment.succeeded":
    case "payment.refunded":
      return {
        metadataWorkspace: event.metadata.workspace_id ?? null,
        subscriptionId: null,
        customerId: event.customerId,
        paymentRef: event.paymentRef,
      };
    default:
      return { metadataWorkspace: null, subscriptionId: null, customerId: null, paymentRef: null };
  }
}

const INTERVAL_LABEL: Record<string, string> = { monthly: "חודשי", annual: "שנתי" };

/**
 * POST /webhooks/psp — signature-verified, deduplicated, applied in order. §14.5
 *
 * The route stores the event and enqueues application. Out-of-order delivery of
 * `renewed` before `payment_failed` would otherwise resurrect a lapsed
 * subscription, so ordering is by `occurred_at` in the worker, not by arrival.
 */
export async function POST_pspWebhook(request: Request): Promise<Response> {
  const raw = await request.text();
  const provider = psp();

  if (!env.pspWebhookSecret) {
    return NextResponse.json({ error: "not_configured" }, { status: 503 });
  }
  if (!provider.verifyWebhook(raw, request.headers)) {
    // 400, not 401: the provider retries on 5xx, and a bad signature will never
    // become a good one.
    return NextResponse.json({ error: "bad_signature" }, { status: 400 });
  }
  const event = provider.parseWebhook(raw);
  if (!event) return NextResponse.json({ error: "bad_payload" }, { status: 400 });

  // tenancy: exempt — stores a signature-verified provider event; the tenant is resolved when applied.
  await withServiceTx(async (db) => {
    await db.query(
      `insert into app.webhook_events
         (provider, external_event_id, event_type, occurred_at, payload)
       values ($1, $2, $3, to_timestamp($4), $5)
       on conflict (provider, external_event_id) do nothing`,
      [pspName(), event.id, event.type, event.created, raw],
    );
  });

  await enqueueNow(
    QUEUES.webhookApply,
    { provider: pspName(), external_event_id: event.id },
    { key: `webhook.apply|${pspName()}|${event.id}` },
  );

  // 200 immediately. The provider's retry budget is not the place to do work.
  return NextResponse.json({ received: true });
}

/** Applies a stored provider event. Called by the webhook.apply worker. */
export async function applyPspEvent(externalEventId: string, providerName: string = pspName()): Promise<string> {
  // Work that must happen only after commit, and outside the transaction:
  // notifications, and the trial reminder's email (an external call).
  const after: (() => Promise<unknown>)[] = [];

  const outcome = await withServiceTx(async (db) => {
    // Tenant predicate: the event row by provider id; the tenant is resolved from the ids the event carries.
    const row = await db.maybe<{
      event_type: string;
      occurred_at: Date;
      payload: unknown;
      applied_at: Date | null;
    }>(
      `select event_type, occurred_at, payload, applied_at from app.webhook_events
        where provider = $1 and external_event_id = $2 for update`,
      [providerName, externalEventId],
    );
    if (!row) return "unknown_event";
    if (row.applied_at) return "already_applied";

    const event = psp().normalizeEvent(row.event_type, row.payload);
    // The live endpoint sends a newer API version, whose invoices omit the
    // payment; read it back rather than recording a paid invoice as zero. A
    // failure throws, and the job retries.
    if (event.type === "invoice.paid" && event.amountPaid > 0 && !event.paymentRef && event.invoiceId) {
      event.paymentRef = await psp().invoicePaymentRef(event.invoiceId);
    }
    const workspaceId = event.type === "ignored" ? null : await resolveWorkspace(db, idsOf(event));
    let result = "ignored";
    if (workspaceId) result = await applyEvent(db, workspaceId, event, row.occurred_at, after);
    else if (event.type !== "ignored") result = "unresolved_workspace";

    // [growth] The funnel's trial_activated comes from here and nowhere else:
    // the provider itself saying this subscription is trialing. Once per
    // workspace (unique index), in this transaction behind a savepoint, with
    // the provider's livemode so test-mode trials are told apart.
    const trial = workspaceId ? trialActivation(event, row.payload) : null;
    if (workspaceId && trial) {
      const trialRow = await recordFunnelInTx(db, {
        event: "trial_activated",
        workspaceId,
        livemode: trial.livemode,
        occurredAt: row.occurred_at,
        meta: trial.meta,
      });
      // [growth] Its server-side StartTrial, only for the row this webhook
      // just wrote (never a backfilled or repeated one), with the pixel's
      // event id and the provider's own time. Attributed to the workspace
      // owner, whose explicit consent decides at send time.
      if (trialRow) {
        const owner = await db.maybe<{ owner_user_id: string | null }>(
          "select owner_user_id from app.workspaces where id = $1",
          [workspaceId],
        );
        if (owner?.owner_user_id) {
          await queueMetaConversionInTx(db, {
            eventName: "StartTrial",
            eventId: trialRow,
            userId: owner.owner_user_id,
            workspaceId,
            eventTime: new Date(row.occurred_at),
            livemode: trial.livemode,
          });
        }
      }
    }

    await db.query(
      `update app.webhook_events set applied_at = now(), apply_error = $3
        where provider = $1 and external_event_id = $2`,
      [providerName, externalEventId, result === "unresolved_workspace" ? "no workspace matched the event" : null],
    );
    return result;
  });

  for (const task of after) {
    try {
      await task();
    } catch (err) {
      console.error("[billing] post-commit task failed", err instanceof Error ? err.message : err);
    }
  }
  return outcome;
}

/**
 * Whether a provider event reports a started trial: a subscription event
 * whose own status is trialing with a trial end. Nothing local (a checkout
 * click, a sync, a reconcile) ever counts.
 */
export function trialActivation(
  event: PspEvent,
  payload: unknown,
): { livemode: boolean; meta: Record<string, unknown> } | null {
  if (event.type !== "subscription.changed") return null;
  const sub = event.subscription;
  if (sub.status !== "trialing" || !sub.trialEnd) return null;
  const object = (payload as { data?: { object?: { livemode?: unknown; trial_start?: unknown } } } | null)?.data?.object;
  const start = typeof object?.trial_start === "number" ? object.trial_start : null;
  return {
    livemode: object?.livemode !== false,
    meta: {
      subscription_id: sub.id || null,
      plan_code: sub.metadata.plan_code ?? null,
      interval: sub.metadata.interval ?? null,
      trial_days: start ? Math.round(((sub.trialEnd - start) / 86400) * 100) / 100 : null,
    },
  };
}

async function applyEvent(
  db: Db,
  workspaceId: string,
  event: PspEvent,
  occurredAt: Date,
  after: (() => Promise<unknown>)[],
): Promise<string> {
  switch (event.type) {
    case "checkout.completed": {
      if (event.customerId) await rememberCustomer(db, workspaceId, event.customerId);
      const hours = Number(event.metadata.topup_hours ?? event.metadata.hours ?? 0);
      if (event.mode === "payment" && hours > 0) {
        const r = await applyPaidTopup(db, {
          workspaceId,
          paymentRef: event.paymentRef ?? `checkout:${event.checkoutId}`,
          amountAgorot: event.amountTotal ?? 0,
          currency: event.currency ?? "ils",
          hours,
          kind: "topup",
          paidAt: occurredAt,
        });
        if (r.applied) after.push(() => notifyBilling(workspaceId, "billing.topup", "billing.topup.body"));
        return r.applied ? "topup_applied" : "topup_duplicate";
      }
      if (event.mode === "subscription" && event.subscriptionId) {
        // Links the ids so later events that carry no metadata still resolve.
        // The subscription's state arrives with its own events.
        await db.query(
          `update app.subscriptions
              set psp_customer_id = coalesce($2, psp_customer_id), psp_subscription_id = $3
            where workspace_id = $1
              and (psp_subscription_id is null or psp_subscription_id = $3
                   or status not in ('active','trialing','past_due'))`,
          [workspaceId, event.customerId, event.subscriptionId],
        );
        return "checkout_linked";
      }
      return "ignored";
    }

    case "subscription.changed":
    case "subscription.deleted": {
      const r = await mirrorSubscription(db, workspaceId, event.subscription, occurredAt);
      if (r.planChanged) {
        after.push(
          () =>
            notifyBilling(
              workspaceId,
              "billing.plan_changed",
              r.planTo === "trial" ? "billing.downgraded.body" : "billing.plan_changed.body",
            ),
          () =>
            audit({
              workspaceId,
              action: "billing.plan_changed",
              metadata: { from: r.planFrom, to: r.planTo, source: "webhook" },
            }),
        );
      }
      if (!r.applied) return "stale";
      return event.type === "subscription.deleted" ? "subscription_lapsed" : "subscription_applied";
    }

    case "subscription.trial_will_end": {
      await mirrorSubscription(db, workspaceId, event.subscription, occurredAt);
      after.push(() => sendTrialReminder(workspaceId));
      return "trial_reminder";
    }

    case "invoice.paid": {
      if (event.amountPaid <= 0 || !event.paymentRef) return "zero_invoice";
      // The plan paid for is the charged price's; a switch's invoice still
      // carries the old plan in its subscription metadata (a pending update
      // takes none), so the metadata only stands in for a price not known here.
      const ctx = await db.maybe<{ display_name: string; interval: string | null; priced_interval: string | null }>(
        `select p.display_name, s.interval,
                case when $3::text is null then null
                     when p.psp_price_annual = $3 then 'annual'
                     when p.psp_price_monthly = $3 then 'monthly' end as priced_interval
           from app.workspaces w
           join app.plans p on p.code = coalesce(
             (select code from app.plans where $3::text is not null and $3 in (psp_price_monthly, psp_price_annual) limit 1),
             $2, w.plan_code)
           left join app.subscriptions s on s.workspace_id = w.id
          where w.id = $1`,
        [workspaceId, event.metadata.plan_code ?? null, event.chargedPriceId],
      );
      const name = ctx?.display_name ?? "";
      const interval = INTERVAL_LABEL[ctx?.priced_interval ?? event.metadata.interval ?? ctx?.interval ?? "monthly"] ?? "";
      const description =
        event.billingReason === "subscription_update"
          ? `עדכון מנוי ${name} (חיוב יחסי)`
          : `מנוי ${name}${interval ? ` — ${interval}` : ""}`;
      const inserted = await db.maybe<{ id: string }>(
        `insert into app.billing_charges
           (workspace_id, kind, psp_payment_ref, psp_invoice_id, description, amount_agorot, currency, paid_at)
         values ($1, 'subscription', $2, $3, $4, $5, $6, $7)
         on conflict (psp_payment_ref) do nothing
         returning id`,
        [workspaceId, event.paymentRef, event.invoiceId, description, event.amountPaid, event.currency.toUpperCase(), occurredAt],
      );
      if (inserted) await issueTaxDocument(db, inserted.id);
      return inserted ? "charge_recorded" : "charge_duplicate";
    }

    case "invoice.payment_failed": {
      // Only a renewal that failed puts the subscription at risk. A plan
      // switch's invoice (a pending update) that failed — Radar blocked the
      // 14 October switch — leaves the subscription as it was, trial included;
      // marking it past_due made the next switch skip ending the trial, and
      // Business was applied inside the Pro trial for nothing. The switch's own
      // dialog says it failed; the subscription's real state arrives with its
      // own events either way. A first payment (subscription_create) is the
      // same: the subscription reports itself incomplete.
      if (event.billingReason === "subscription_update" || event.billingReason === "subscription_create") {
        return "switch_payment_failed";
      }
      await db.query(
        `update app.subscriptions set status = 'past_due', updated_at = $2
          where workspace_id = $1 and updated_at < $2
            and ($3::text is null or psp_subscription_id = $3)`,
        [workspaceId, occurredAt, event.subscriptionId],
      );
      after.push(() => notifyBilling(workspaceId, "billing.payment_failed", "billing.payment_failed.body"));
      return "payment_failed";
    }

    case "payment.succeeded": {
      const kind = event.metadata.kind;
      const hours = Number(event.metadata.hours ?? event.metadata.topup_hours ?? 0);
      if ((kind !== "auto_recharge" && kind !== "topup") || hours <= 0) return "ignored";
      const r = await applyPaidTopup(db, {
        workspaceId,
        paymentRef: event.paymentRef,
        amountAgorot: event.amount,
        currency: event.currency,
        hours,
        kind,
        paidAt: occurredAt,
      });
      if (r.applied) {
        after.push(() =>
          kind === "auto_recharge"
            ? notifyBilling(workspaceId, "billing.auto_recharge", "billing.auto_recharge.body")
            : notifyBilling(workspaceId, "billing.topup", "billing.topup.body"),
        );
      }
      return r.applied ? "topup_applied" : "topup_duplicate";
    }

    case "payment.refunded": {
      if (!event.paymentRef) return "ignored";
      const charge = await db.maybe<{ id: string }>(
        "select id from app.billing_charges where psp_payment_ref = $1 and workspace_id = $2",
        [event.paymentRef, workspaceId],
      );
      if (!charge) return "refund_unmatched";
      await recordRefund(db, charge.id, event.amountRefunded, event.latestRefundId ?? `${event.paymentRef}:${event.amountRefunded}`);
      return "refund_recorded";
    }

    default:
      return "ignored";
  }
}

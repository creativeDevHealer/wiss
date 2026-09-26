"use client";

import { useCallback, useEffect, useState } from "react";
import {
  CircleCheck,
  CircleX,
  CreditCard,
  Crown,
  Download,
  FileText,
  RotateCw,
  TriangleAlert,
  Users,
} from "@/components/icons";
import { EmbeddedCheckoutDialog, type EmbeddedCheckoutSession } from "@/components/billing/EmbeddedCheckoutDialog";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Chip, Field, Input, Pill, SectionCard, Toggle } from "@/components/ui/primitives";
import { Skeleton } from "@/components/ui/Skeleton";
import { QuotaBanner } from "@/components/shell/NavSidebar";
import {
  formatAgorot,
  formatHours,
  formatIsraelDate,
  formatSessionLength,
  hasFeature,
  lastValidDay,
  planPrice,
  refreshQuotaStatus,
  usePlans,
  useQuotaStatus,
  type LivePlan,
} from "@/lib/usePlans";
import { useT, type Translator } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { api, ApiError, useStore } from "@/lib/store";

/**
 * Settings → Billing — screenshots 37/38. FR-BIL-002 … -005, -012, -013, -015,
 * FR-TEA-008, FR-SET-004.
 *
 * Every plan name, price, quota figure and entitlement here is read from live
 * plan data (usePlans) — the table enforcement reads — and every action goes
 * to the server that performs it: cancelling, resuming, refunding a specific
 * purchase, buying hours, switching auto-recharge, changing extra seats and
 * editing the details printed on tax invoices. Card entry stays on the
 * provider's hosted pages (FR-BIL-014).
 *
 * The screenshots show a workspace on the trial: the subscription, the quota in
 * meetings, what the plan includes, the payment method and auto-recharge, then
 * "בחר תוכנית". Top-ups, seats, invoice details, invoices and purchases appear
 * once they apply — a plan that sells hours, a subscription that has existed.
 */

interface SubPayload {
  plan_code: string;
  is_admin: boolean;
  subscription: {
    plan_code: string;
    status: string;
    interval: string;
    current_period_end: string | null;
    cancel_at_period_end: boolean;
    trial_end: string | null;
    extra_seats: number;
    has_billing_account: boolean;
  } | null;
  trial_eligible: boolean;
  billing_configured: boolean;
  tax_invoices_configured: boolean;
  vat_rate_percent: number;
  refund_window_days: number;
  cancellation_fee: { percent: number; cap_agorot: number };
}

interface PaymentMethodPayload {
  configured: boolean;
  card: { brand: string | null; last4: string | null; exp_month: number | null; exp_year: number | null } | null;
}

const LIVE = ["active", "trialing", "past_due"];

/** Subscription statuses with a label; anything else is shown as the provider sent it. */
const SUB_STATUSES = [
  "active",
  "trialing",
  "past_due",
  "canceled",
  "unpaid",
  "incomplete",
  "incomplete_expired",
  "paused",
] as const;
type SubStatus = (typeof SUB_STATUSES)[number];
const isSubStatus = (s: string): s is SubStatus => (SUB_STATUSES as readonly string[]).includes(s);

/**
 * "מה כולל המנוי", in the order of 37.jpg. Each row is answered by the live
 * plan: team members by the seats it includes, the rest by its feature flags.
 */
const INCLUDED: { key: "seats" | "summary" | "chat" | "assistant" | "live_interim" | "video" | "workspace"; on: (p: LivePlan) => boolean }[] = [
  { key: "seats", on: (p) => p.seats_included > 1 },
  { key: "summary", on: (p) => hasFeature(p, "summary") },
  { key: "chat", on: (p) => hasFeature(p, "chat") },
  { key: "assistant", on: (p) => hasFeature(p, "assistant") },
  { key: "live_interim", on: (p) => hasFeature(p, "live_interim") },
  { key: "video", on: (p) => hasFeature(p, "video") },
  { key: "workspace", on: (p) => hasFeature(p, "workspace") },
];

/** Problem codes this tab explains in its own words (plat.billing.errors.*). */
const KNOWN_ERRORS = [
  "not_configured",
  "forbidden",
  "no_billing_account",
  "card_required",
  "card_declined",
  "psp_refused",
  "psp_unreachable",
  "refund_window_closed",
  "already_refunded",
  "hours_used",
  "nothing_to_refund",
  "subscription_required",
  "seats_not_available",
  "seats_in_use",
  "psp_price_missing",
  "price_unavailable",
  "rate_limited",
] as const;
type KnownError = (typeof KNOWN_ERRORS)[number];
const isKnownError = (c: string): c is KnownError => (KNOWN_ERRORS as readonly string[]).includes(c);

/** Localises a problem by its stable code — never the server's operator text. */
function errorText(t: Translator, err: unknown, fallback: TKey): string {
  if (!(err instanceof ApiError)) return t(fallback);
  const code = (err.meta?.code as string | undefined) ?? err.code;
  if (code === "validation_failed") {
    const f = err.meta?.field;
    return t(
      f === "tax_id"
        ? "plat.billing.errors.taxId"
        : f === "invoice_email"
          ? "plat.billing.errors.invoiceEmail"
          : "plat.billing.errors.field",
    );
  }
  return isKnownError(code) ? t(`plat.billing.errors.${code}` as const) : t(fallback);
}

/** A GET that reports loading, error and data, and can be re-run. null path = do not fetch. */
function useLoad<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState<boolean>(path !== null);

  const reload = useCallback(async () => {
    if (path === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      setData(await api<T>(path));
      setError(null);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { data, error, loading, reload, setData };
}

type Note = { tone: "ok" | "error"; text: string } | null;

function NoteLine({ note }: { note: Note }) {
  if (!note) return null;
  return (
    <p
      role={note.tone === "error" ? "alert" : "status"}
      className={`text-[0.8125rem] leading-5 ${note.tone === "error" ? "text-[var(--color-danger)]" : "text-[var(--color-ok)]"}`}
    >
      {note.text}
    </p>
  );
}

function LoadFailed({ onRetry, text }: { onRetry: () => void; text?: string }) {
  const t = useT();
  return (
    <p role="alert" className="flex flex-wrap items-center gap-2 text-[0.8125rem] text-[var(--color-danger)]">
      {text ?? t("plat.billing.loadFailed")}
      <button type="button" onClick={onRetry} className="font-bold underline underline-offset-2">
        {t("plat.common.tryAgain")}
      </button>
    </p>
  );
}

/**
 * The card of 37.jpg: a small icon beside the title, an optional control at the
 * inline end, and the content straight under the header — no icon tile, no
 * divider.
 */
function BillingCard({
  icon,
  title,
  subtitle,
  action,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  subtitle?: string;
  action?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <section className="surface px-6 py-5">
      <header className="flex items-start gap-2.5">
        <span className="mt-1 shrink-0 text-[var(--accent-brand)]" aria-hidden>
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-[0.95rem] font-bold leading-6 text-[var(--ink)]">{title}</h2>
          {subtitle ? <p className="text-[0.8125rem] leading-5 text-[var(--muted)]">{subtitle}</p> : null}
        </div>
        {action}
      </header>
      {children ? <div className="mt-4 space-y-3">{children}</div> : null}
    </section>
  );
}

/** The dashed empty-state box of 37/38 — no card, no auto-recharge. */
function DashedNote({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex items-center gap-2.5 rounded-xl border border-dashed border-[var(--line-strong)] px-4 py-3.5 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
      <CreditCard size={16} className="shrink-0 text-[var(--faint)]" />
      <span>{children}</span>
    </p>
  );
}

// ---------------------------------------------------------------------------

export function BillingTab() {
  const t = useT();
  const { user } = useStore();
  const { byCode, error: plansError, reload: reloadPlans } = usePlans();
  const plan = byCode(user.plan);
  const sub = useLoad<SubPayload>("/billing/subscription");
  const isAdmin = sub.data?.is_admin ?? false;
  const pm = useLoad<PaymentMethodPayload>(isAdmin ? "/billing/payment-method" : null);
  const [flash, setFlash] = useState<TKey | null>(null);
  const s = sub.data?.subscription ?? null;
  const live = !!s && LIVE.includes(s.status);
  // Hours are sold only on a plan that prices them; the trial counts meetings.
  const sellsHours = !!plan && plan.overage_cents_hour > 0;

  // Back from the provider's hosted page. The plan and the hours change when
  // the provider's webhook lands, usually within seconds, so re-read a few times.
  useEffect(() => {
    let params: URLSearchParams;
    try {
      params = new URLSearchParams(window.location.search);
    } catch {
      return;
    }
    const checkout = params.get("checkout") === "success";
    const topup = params.get("topup") === "success";
    if (!checkout && !topup) return;
    setFlash(checkout ? "plat.billing.flashCheckout" : "plat.billing.flashTopup");
    const timers = [3000, 8000, 20000].map((ms) =>
      window.setTimeout(() => {
        void sub.reload();
        refreshQuotaStatus();
      }, ms),
    );
    return () => timers.forEach((id) => window.clearTimeout(id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <QuotaBanner />
      {flash ? (
        <p role="status" className="rounded-xl bg-[var(--color-ok-soft)] px-4 py-3 text-[0.875rem] text-[var(--color-ok)]">
          {t(flash)}
        </p>
      ) : null}
      {plansError ? (
        <div role="alert" className="surface flex flex-wrap items-center gap-3 px-6 py-4 text-[0.875rem] text-[var(--color-danger)]">
          {t("plat.plans.unavailable")}
          <Button size="sm" variant="secondary" onClick={reloadPlans}>
            {t("plat.common.tryAgain")}
          </Button>
        </div>
      ) : null}

      <SubscriptionCard state={sub} plan={plan} />
      <QuotaCard />
      <IncludedCard plan={plan} />

      {sub.data && !isAdmin ? (
        <p className="surface px-6 py-4 text-[0.8125rem] leading-6 text-[var(--muted)]">{t("plat.billing.adminsOnly")}</p>
      ) : null}

      {isAdmin ? (
        <>
          <PaymentMethodCard pm={pm} />
          <AutoRechargeCard pm={pm} sellsHours={sellsHours} />
        </>
      ) : null}

      {sellsHours && plan ? (
        <div id="topup" className="scroll-mt-24">
          <TopUpCard plan={plan} isAdmin={isAdmin} />
        </div>
      ) : null}

      {isAdmin && plan && plan.extra_seat_cents !== null ? <SeatsCard state={sub} plan={plan} /> : null}

      {/* The invoice details, the invoices and the 14-day cancellations belong
          to a workspace that has had a subscription (FR-BIL-013, FR-BIL-015). */}
      {isAdmin && s ? (
        <>
          <ProfileCard />
          <DocumentsCard />
          <PurchasesCard onChanged={() => void sub.reload()} windowDays={sub.data?.refund_window_days ?? 14} />
        </>
      ) : null}

      <div className="flex justify-end">
        <ButtonLink href="/pricing">
          {t(live ? "plat.billing.subscription.changePlan" : "plat.billing.subscription.toPlans")}
        </ButtonLink>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// The subscription. FR-BIL-012, FR-BIL-016
// ---------------------------------------------------------------------------
function SubscriptionCard({ state, plan }: { state: ReturnType<typeof useLoad<SubPayload>>; plan: LivePlan | null }) {
  const t = useT();
  const [busy, setBusy] = useState<"cancel" | "resume" | null>(null);
  const [note, setNote] = useState<Note>(null);
  const data = state.data;
  const s = data?.subscription ?? null;
  const live = !!s && LIVE.includes(s.status);
  const trialing = s?.status === "trialing" && !!s.trial_end;
  const until = s?.trial_end && trialing ? s.trial_end : s?.current_period_end;
  const date = (iso: string) => formatIsraelDate(iso, t.locale);
  const untilText = () => (until ? date(until) : t("plat.billing.subscription.periodEnd"));
  const perMonth = plan && s && live ? planPrice(plan, s.interval === "annual" ? "annual" : "monthly") : null;

  async function act(path: "cancel" | "resume") {
    if (path === "cancel") {
      const text = trialing
        ? t("plat.billing.subscription.confirmCancelTrial", { date: date(s!.trial_end!) })
        : t("plat.billing.subscription.confirmCancel", { date: untilText() });
      if (!window.confirm(text)) return;
    }
    setBusy(path);
    setNote(null);
    try {
      await api(`/billing/${path}`, { method: "POST", json: {} });
      setNote({
        tone: "ok",
        text:
          path === "resume"
            ? t("plat.billing.subscription.resumed")
            : trialing
              ? t("plat.billing.subscription.cancelledTrial")
              : t("plat.billing.subscription.cancelledOn", { date: untilText() }),
      });
      await state.reload();
    } catch (err) {
      setNote({ tone: "error", text: errorText(t, err, "plat.billing.subscription.actionFailed") });
    } finally {
      setBusy(null);
    }
  }

  return (
    <section aria-labelledby="billing-subscription" className="surface bg-clouds-soft overflow-hidden px-6 py-5">
      <div className="flex items-start gap-3">
        <span className="grid size-12 shrink-0 place-items-center rounded-2xl bg-[var(--tint-brand-strong)] text-[var(--accent-brand)]">
          <Crown size={22} variant="Bold" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 id="billing-subscription" className="text-[0.75rem] font-medium text-[var(--muted)]">
            {t("plat.billing.subscription.title")}
          </h2>
          <p className="mt-0.5 flex flex-wrap items-baseline gap-x-2">
            <span className="text-[1.5rem] font-extrabold leading-8 text-[var(--ink)]">
              {plan ? <bdi>{plan.display_name}</bdi> : <Skeleton w={90} h={24} />}
            </span>
            <span className="text-[0.875rem] text-[var(--muted)]">
              {perMonth !== null ? (
                <>
                  <bdi>{formatAgorot(perMonth, t.locale)}</bdi> {t("plat.billing.subscription.perMonth")}
                </>
              ) : (
                <span aria-hidden>--</span>
              )}
            </span>
          </p>
        </div>
        {state.loading && !data ? (
          <Skeleton w={70} h={20} r={999} />
        ) : (
          <Pill tone={s?.status === "past_due" ? "danger" : live ? (s!.cancel_at_period_end ? "warn" : "ok") : "neutral"}>
            {!s || !live
              ? t("plat.billing.subscription.noPaid")
              : s.cancel_at_period_end
                ? t("plat.billing.subscription.endsAtPeriodEnd")
                : isSubStatus(s.status)
                  ? t(`plat.billing.status.${s.status}` as const)
                  : s.status}
          </Pill>
        )}
      </div>

      {state.error && !data ? (
        <div className="mt-3">
          <LoadFailed onRetry={() => void state.reload()} />
        </div>
      ) : null}

      <div className="mt-5 grid overflow-hidden rounded-xl bg-[var(--surface)] text-[0.8125rem] sm:grid-cols-2">
        <div className="px-4 py-3">
          <p className="text-[var(--muted)]">{t("plat.cycle.label")}</p>
          <p className="mt-1 font-semibold text-[var(--ink)]">
            {s && live ? t(s.interval === "annual" ? "plat.cycle.annual" : "plat.cycle.monthly") : "-"}
          </p>
        </div>
        {s && live ? (
          <div className="px-4 py-3">
            <p className="text-[var(--muted)]">
              {t(
                s.cancel_at_period_end
                  ? "plat.billing.subscription.accessUntil"
                  : trialing
                    ? "plat.billing.subscription.firstCharge"
                    : "plat.billing.subscription.nextCharge",
              )}
            </p>
            <p className="mt-1 font-semibold text-[var(--ink)]">{until ? <bdi>{date(until)}</bdi> : "—"}</p>
          </div>
        ) : (
          <div aria-hidden className="hidden bg-[var(--sunken)] sm:block" />
        )}
      </div>

      {s && trialing && !s.cancel_at_period_end ? (
        <p className="mt-3 text-[0.8125rem] leading-6 text-[var(--muted)]">
          {t.rich("plat.billing.subscription.trialEnds", { date: <bdi>{date(s.trial_end!)}</bdi> })}
        </p>
      ) : null}

      {s?.status === "past_due" ? (
        <p role="alert" className="mt-3 flex items-start gap-2 rounded-xl bg-[var(--color-danger-soft)] px-3 py-2.5 text-[0.8125rem] leading-5 text-[var(--color-danger)]">
          <TriangleAlert size={15} className="mt-0.5 shrink-0" />
          {t("plat.billing.subscription.pastDue")}
        </p>
      ) : null}

      {note ? (
        <div className="mt-3">
          <NoteLine note={note} />
        </div>
      ) : null}

      {data?.is_admin && s && live ? (
        <div className="mt-4 flex flex-wrap gap-2">
          {s.cancel_at_period_end ? (
            <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => void act("resume")}>
              {busy === "resume" ? t("plat.billing.subscription.resuming") : t("plat.billing.subscription.resume")}
            </Button>
          ) : (
            <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => void act("cancel")}>
              {busy === "cancel"
                ? t("plat.common.cancelling")
                : trialing
                  ? t("plat.billing.subscription.cancelTrial")
                  : t("plat.billing.subscription.cancel")}
            </Button>
          )}
        </div>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Quota — in the plan's own unit: meetings for the trial, hours for a paid
// plan. FR-BIL-001, FR-BIL-002, FR-BIL-005
// ---------------------------------------------------------------------------
function QuotaCard() {
  const t = useT();
  const { quota, failed, refresh } = useQuotaStatus();
  const hours = (seconds: number) => formatHours(seconds, t.locale);
  const meetings = quota?.meetings ?? null;
  const tone =
    quota?.warning === "exhausted"
      ? "bg-[var(--color-danger)]"
      : quota?.warning === "warning"
        ? "bg-[var(--color-warn)]"
        : "bg-[var(--color-brand-500)]";
  const pct = !quota
    ? 0
    : meetings
      ? meetings.limit > 0
        ? Math.min(100, (meetings.used / meetings.limit) * 100)
        : 100
      : quota.entitled_seconds > 0
        ? Math.min(100, (quota.consumed_seconds / quota.entitled_seconds) * 100)
        : 0;

  return (
    <BillingCard icon={<CircleCheck size={17} variant="Bold" />} title={t("plat.billing.quota.title")}>
      {!quota ? (
        failed ? (
          <LoadFailed onRetry={refresh} text={t("plat.billing.quota.loadFailed")} />
        ) : (
          <>
            <Skeleton w="60%" h={14} />
            <Skeleton w="100%" h={8} r={999} />
          </>
        )
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 text-[0.875rem]">
            <span className="text-[var(--ink-2)]">
              {t(meetings ? "plat.billing.quota.meetingsLabel" : "plat.billing.quota.hoursLabel")}
            </span>
            <span className="text-[var(--muted)]">
              {meetings
                ? t.rich("plat.billing.quota.meetingsFigures", {
                    usage: (
                      <strong className="font-bold text-[var(--ink)]">
                        <bdi dir="ltr">
                          {meetings.used} / {meetings.limit}
                        </bdi>
                      </strong>
                    ),
                    n: <bdi>{meetings.remaining}</bdi>,
                  })
                : t.rich("plat.billing.quota.hoursFigures", {
                    usage: (
                      <strong className="font-bold text-[var(--ink)]">
                        <bdi dir="ltr">
                          {hours(quota.consumed_seconds)} / {hours(quota.entitled_seconds)}
                        </bdi>
                      </strong>
                    ),
                    n: <bdi>{hours(quota.remaining_seconds)}</bdi>,
                  })}
            </span>
          </div>
          <div
            className="h-2 overflow-hidden rounded-full bg-[var(--sunken)]"
            role="progressbar"
            aria-label={t("plat.billing.quota.progressLabel")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(pct)}
            aria-valuetext={
              meetings
                ? t("plat.billing.quota.usedMeetings", { used: meetings.used, total: meetings.limit })
                : t("plat.billing.quota.used", {
                    used: hours(quota.consumed_seconds),
                    total: hours(quota.entitled_seconds),
                  })
            }
          >
            <div className={`h-full rounded-full ${tone}`} style={{ width: `${pct}%` }} />
          </div>
          {!meetings && quota.topup_seconds > 0 ? (
            <p className="text-[0.75rem] text-[var(--muted)]">
              {t.rich("plat.billing.quota.topup", {
                hours: <bdi>{hours(quota.topup_seconds)}</bdi>,
                date: <bdi>{lastValidDay(quota.resets_at, t.locale)}</bdi>,
              })}
            </p>
          ) : null}
          {!meetings && quota.held_seconds > 0 ? (
            <p className="text-[0.75rem] text-[var(--muted)]">
              {t.rich("plat.billing.quota.held", { hours: <bdi>{hours(quota.held_seconds)}</bdi> })}
            </p>
          ) : null}
          <div aria-live="polite">
            {quota.warning !== "none" ? (
              <p
                className={`flex items-start gap-2 text-[0.8125rem] font-semibold leading-5 ${
                  quota.warning === "exhausted" ? "text-[var(--color-danger)]" : "text-[var(--color-warn)]"
                }`}
              >
                <TriangleAlert size={15} className="mt-0.5 shrink-0" />
                {t(
                  quota.warning === "exhausted"
                    ? meetings
                      ? "plat.billing.quota.exhaustedMeetings"
                      : "plat.billing.quota.exhausted"
                    : "plat.billing.quota.warning",
                )}
              </p>
            ) : null}
          </div>
          {/* FR-BIL-002: the reset rule beside a quota in hours. The trial's
              card, as in 37.jpg, carries the figures alone. */}
          {!meetings ? (
            <p className="text-[0.75rem] leading-5 text-[var(--muted)]">
              {t("plat.plans.quotaReset")}{" "}
              {t.rich("plat.billing.quota.nextReset", {
                date: <bdi>{formatIsraelDate(quota.resets_at, t.locale)}</bdi>,
              })}
            </p>
          ) : null}
        </>
      )}
    </BillingCard>
  );
}

// ---------------------------------------------------------------------------
// What the plan includes — generated from the row enforcement reads. FR-SET-004
// ---------------------------------------------------------------------------
function IncludedCard({ plan }: { plan: LivePlan | null }) {
  const t = useT();
  return (
    <BillingCard
      icon={<Crown size={17} variant="Bold" />}
      title={t("plat.billing.included.title")}
      action={
        plan ? (
          <span className="mt-1 text-[0.75rem] text-[var(--muted)]">
            <bdi>{plan.display_name}</bdi>
          </span>
        ) : null
      }
    >
      {!plan ? (
        <Skeleton w="100%" h={80} r={10} />
      ) : (
        <ul className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
          {INCLUDED.map((item) => {
            const on = item.on(plan);
            return (
              <li key={item.key} className="flex items-center gap-2 text-[0.875rem]">
                {on ? (
                  <CircleCheck
                    size={16}
                    variant="Bold"
                    className="shrink-0 text-[color-mix(in_oklab,var(--color-brand-500)_60%,var(--surface))]"
                  />
                ) : (
                  <CircleX size={16} variant="Bold" className="shrink-0 text-[var(--line-strong)]" />
                )}
                <span className={on ? "text-[var(--ink)]" : "text-[var(--faint)] line-through decoration-1"}>
                  {t(`plat.billing.included.items.${item.key}` as const, { n: plan.seats_included })}
                  <span className="sr-only">{t(on ? "plat.billing.included.on" : "plat.billing.included.off")}</span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </BillingCard>
  );
}

// ---------------------------------------------------------------------------
// Payment method — on the provider's hosted page (FR-BIL-014).
// ---------------------------------------------------------------------------
function PaymentMethodCard({ pm }: { pm: ReturnType<typeof useLoad<PaymentMethodPayload>> }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);
  const card = pm.data?.card ?? null;

  async function open() {
    setBusy(true);
    setNote(null);
    try {
      const r = await api<{ url: string }>("/billing/portal", { method: "POST", json: {} });
      window.location.href = r.url;
    } catch (err) {
      setNote({ tone: "error", text: errorText(t, err, "plat.billing.payment.openFailed") });
      setBusy(false);
    }
  }

  return (
    <BillingCard
      icon={<CreditCard size={17} variant="Bold" />}
      title={t("plat.billing.payment.title")}
      action={
        <Button size="sm" variant="soft" onClick={() => void open()} disabled={busy}>
          {busy ? t("plat.common.opening") : card ? t("plat.billing.payment.manage") : t("plat.billing.payment.add")}
        </Button>
      }
    >
      {pm.loading ? (
        <Skeleton w="100%" h={48} r={12} />
      ) : pm.error ? (
        <LoadFailed onRetry={() => void pm.reload()} />
      ) : card ? (
        <p className="flex items-center gap-2.5 rounded-xl border border-[var(--line)] px-4 py-3.5 text-[0.8125rem] text-[var(--ink-2)]">
          <CreditCard size={16} className="shrink-0 text-[var(--accent-brand)]" />
          <span>
            <bdi dir="ltr">
              {card.brand ?? "card"} •••• {card.last4 ?? "????"}
            </bdi>
            {card.exp_month && card.exp_year ? (
              <>
                {" "}
                ·{" "}
                {t.rich("plat.billing.payment.validUntil", {
                  date: (
                    <bdi dir="ltr">
                      {String(card.exp_month).padStart(2, "0")}/{card.exp_year}
                    </bdi>
                  ),
                })}
              </>
            ) : null}
          </span>
        </p>
      ) : (
        <DashedNote>{t("plat.billing.payment.none")}</DashedNote>
      )}
      <NoteLine note={note} />
    </BillingCard>
  );
}

// ---------------------------------------------------------------------------
// Auto-recharge. FR-BIL-004 — off by default, needs a stored card, can be
// switched off at any time. A plan that sells no hours (the trial) has nothing
// to recharge, so the switch stays off there.
// ---------------------------------------------------------------------------
interface AutoState {
  enabled: boolean;
  hours: number;
  threshold_seconds: number;
  disabled_reason: string | null;
  price_per_hour_agorot: number;
  block_price_agorot: number;
  max_per_period: number;
}

/** Why the server switched auto-recharge off (plat.billing.auto.disabled.*). */
const DISABLED_REASONS = ["card_declined", "charge_refused", "authentication_required", "no_card"] as const;
type DisabledReason = (typeof DISABLED_REASONS)[number];
const isDisabledReason = (r: string): r is DisabledReason => (DISABLED_REASONS as readonly string[]).includes(r);

function AutoRechargeCard({
  pm,
  sellsHours,
}: {
  pm: ReturnType<typeof useLoad<PaymentMethodPayload>>;
  sellsHours: boolean;
}) {
  const t = useT();
  const state = useLoad<AutoState>("/billing/auto-recharge");
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<Note>(null);
  const s = state.data;
  const card = pm.data?.card ?? null;

  async function save(patch: Partial<{ enabled: boolean; hours: number; threshold_minutes: number }>) {
    if (!s) return;
    setSaving(true);
    setNote(null);
    try {
      const next = await api<AutoState>("/billing/auto-recharge", {
        method: "PUT",
        json: {
          enabled: patch.enabled ?? s.enabled,
          hours: patch.hours ?? s.hours,
          threshold_minutes: patch.threshold_minutes ?? Math.round(s.threshold_seconds / 60),
        },
      });
      state.setData(next);
      if (patch.enabled !== undefined) {
        setNote({ tone: "ok", text: t(patch.enabled ? "plat.billing.auto.enabled" : "plat.billing.auto.turnedOff") });
      }
    } catch (err) {
      setNote({ tone: "error", text: errorText(t, err, "plat.billing.saveFailed") });
    } finally {
      setSaving(false);
    }
  }

  const canEnable = !!card && sellsHours;
  return (
    <BillingCard
      icon={<RotateCw size={17} />}
      title={t("plat.billing.auto.title")}
      subtitle={t("plat.billing.auto.subtitle")}
      action={
        <Toggle
          label={t("plat.billing.auto.title")}
          checked={!!s?.enabled}
          onChange={(v) => void save({ enabled: v })}
          disabled={!s || saving || (!s.enabled && !canEnable)}
        />
      }
    >
      {state.error && !s ? (
        <LoadFailed onRetry={() => void state.reload()} />
      ) : !s ? (
        <Skeleton w="80%" h={14} />
      ) : (
        <>
          {pm.loading ? (
            <p className="text-[0.8125rem] text-[var(--muted)]" aria-live="polite">
              {t("plat.billing.auto.checkingCard")}
            </p>
          ) : !card ? (
            <DashedNote>
              {pm.data && !pm.data.configured ? t("plat.billing.auto.notConfigured") : t("plat.billing.auto.noCard")}
            </DashedNote>
          ) : (
            <p className="text-[0.8125rem] text-[var(--ink-2)]" aria-live="polite">
              {t.rich("plat.billing.auto.savedCard", {
                card: (
                  <bdi dir="ltr">
                    {card.brand ?? "card"} •••• {card.last4 ?? "????"}
                  </bdi>
                ),
              })}
            </p>
          )}
          {s.disabled_reason && !s.enabled ? (
            <p role="status" className="flex items-start gap-2 text-[0.8125rem] text-[var(--color-warn)]">
              <TriangleAlert size={15} className="mt-0.5 shrink-0" />
              {isDisabledReason(s.disabled_reason)
                ? t(`plat.billing.auto.disabled.${s.disabled_reason}` as const)
                : t("plat.billing.auto.disabled.generic")}
            </p>
          ) : null}
          {card && sellsHours ? (
            <>
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("plat.billing.auto.hoursGroup")}>
                <span className="me-1 text-[0.8125rem] text-[var(--muted)]">{t("plat.billing.auto.perCharge")}</span>
                {[2, 5, 10, 20].map((h) => (
                  <Chip key={h} selected={s.hours === h} onClick={() => !saving && void save({ hours: h })}>
                    {t.rich("plat.format.hours", { n: <bdi>{h}</bdi> })}
                  </Chip>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("plat.billing.auto.whenGroup")}>
                <span className="me-1 text-[0.8125rem] text-[var(--muted)]">{t("plat.billing.auto.whenBelow")}</span>
                {[30, 60, 120].map((m) => (
                  <Chip
                    key={m}
                    selected={Math.round(s.threshold_seconds / 60) === m}
                    onClick={() => !saving && void save({ threshold_minutes: m })}
                  >
                    {formatSessionLength(m * 60, t.locale)}
                  </Chip>
                ))}
              </div>
              <p className="rounded-xl bg-[var(--sunken)] px-4 py-3 text-[0.8125rem] leading-6 text-[var(--ink-2)]">
                {t.rich("plat.billing.auto.explain", {
                  threshold: formatSessionLength(s.threshold_seconds, t.locale),
                  price: <bdi>{formatAgorot(s.block_price_agorot, t.locale)}</bdi>,
                  hours: <bdi>{s.hours}</bdi>,
                  max: <bdi>{s.max_per_period}</bdi>,
                })}
              </p>
            </>
          ) : null}
          {/* FR-BIL-003: stated before any purchase, not after. */}
          <p className="text-[0.75rem] leading-5 text-[var(--muted)]">{t("plat.billing.auto.hoursNote")}</p>
          <NoteLine note={note} />
        </>
      )}
    </BillingCard>
  );
}

// ---------------------------------------------------------------------------
// Top-up. FR-BIL-003 — the month-only validity stated before purchase.
// ---------------------------------------------------------------------------
function TopUpCard({ plan, isAdmin }: { plan: LivePlan | null; isAdmin: boolean }) {
  const t = useT();
  const { quota } = useQuotaStatus();
  const [hours, setHours] = useState(5);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);
  const [embedded, setEmbedded] = useState<EmbeddedCheckoutSession | null>(null);
  const rate = plan && plan.overage_cents_hour > 0 ? plan.overage_cents_hour : null;

  async function buy(hosted = false) {
    setBusy(true);
    setNote(null);
    try {
      const res = await api<{ url: string | null; client_secret?: string | null; publishable_key?: string | null }>(
        "/billing/topup",
        { method: "POST", json: { hours, ...(hosted ? { hosted: true } : {}) } },
      );
      // The card form in a dialog here; the provider's own page only as a fallback.
      if (res.client_secret && res.publishable_key) {
        setEmbedded({ clientSecret: res.client_secret, publishableKey: res.publishable_key });
        setBusy(false);
        return;
      }
      if (!res.url) throw new Error("no checkout page");
      window.location.href = res.url;
    } catch (err) {
      setNote({ tone: "error", text: errorText(t, err, "plat.billing.topup.failed") });
      setBusy(false);
    }
  }

  return (
    <SectionCard icon={<CreditCard size={17} />} title={t("plat.billing.topup.title")} subtitle={t("plat.billing.topup.subtitle")}>
      <div className="space-y-3 border-t border-[var(--line)] px-6 py-5">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("plat.billing.topup.amountLabel")}>
          {[1, 5, 10, 20].map((h) => (
            <Chip key={h} selected={hours === h} onClick={() => setHours(h)}>
              <bdi>{h}</bdi> {t(h === 1 ? "plat.billing.topup.hourOne" : "plat.billing.topup.hourMany")}
            </Chip>
          ))}
          <span className="ms-auto text-[0.9375rem] font-semibold text-[var(--ink)]" aria-live="polite">
            {rate === null ? (
              plan ? (
                t("plat.billing.topup.noRate")
              ) : (
                <Skeleton w={50} h={14} />
              )
            ) : (
              <bdi>{formatAgorot(rate * hours, t.locale)}</bdi>
            )}
          </span>
        </div>
        {rate !== null ? (
          <p className="text-[0.75rem] text-[var(--muted)]">
            {t.rich("plat.billing.topup.perHour", { price: <bdi>{formatAgorot(rate, t.locale)}</bdi> })}
          </p>
        ) : null}
        {/* FR-BIL-003: stated before purchase, not after. */}
        <p className="rounded-xl bg-[var(--sunken)] px-4 py-3 text-[0.8125rem] leading-6 text-[var(--ink-2)]">
          {quota ? (
            <>
              {t.rich("plat.billing.topup.validUntil", { date: <bdi>{lastValidDay(quota.resets_at, t.locale)}</bdi> })}{" "}
              {t("plat.plans.topupExpiry")}
            </>
          ) : (
            t("plat.plans.topupExpiry")
          )}{" "}
          {t("plat.billing.topup.cardSaved")}
        </p>
        <NoteLine note={note} />
        <EmbeddedCheckoutDialog
          session={embedded}
          onClose={() => setEmbedded(null)}
          // Paid: the page reloads with the success note and the new balance.
          onComplete={() => window.location.assign("/settings?tab=billing&topup=success")}
          onFallback={() => {
            setEmbedded(null);
            void buy(true);
          }}
        />
        <Button size="sm" onClick={() => void buy()} disabled={busy || !isAdmin || rate === null}>
          {busy ? t("plat.billing.topup.opening") : t("plat.billing.topup.pay")}
        </Button>
        {!isAdmin ? <p className="text-[0.75rem] text-[var(--muted)]">{t("plat.billing.topup.adminsOnly")}</p> : null}
      </div>
    </SectionCard>
  );
}

// ---------------------------------------------------------------------------
// Extra seats. C7, FR-TEA-008
// ---------------------------------------------------------------------------
function SeatsCard({ state, plan }: { state: ReturnType<typeof useLoad<SubPayload>>; plan: LivePlan }) {
  const t = useT();
  const s = state.data?.subscription ?? null;
  const live = !!s && LIVE.includes(s.status);
  const current = s?.extra_seats ?? 0;
  const [count, setCount] = useState(current);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);

  useEffect(() => setCount(current), [current]);

  async function save() {
    setBusy(true);
    setNote(null);
    try {
      const r = await api<{ extra_seats: number; seat_limit: number }>("/billing/seats", {
        method: "POST",
        json: { count },
      });
      setNote({ tone: "ok", text: t("plat.billing.seats.updated", { n: r.seat_limit }) });
      await state.reload();
    } catch (err) {
      setNote({ tone: "error", text: errorText(t, err, "plat.billing.seats.failed") });
    } finally {
      setBusy(false);
    }
  }

  const seatPrice = plan.extra_seat_cents ?? 0;
  return (
    <SectionCard
      icon={<Users size={17} />}
      title={t("plat.billing.seats.title")}
      subtitle={t("plat.billing.seats.subtitle", {
        plan: plan.display_name,
        n: plan.seats_included,
        price: formatAgorot(seatPrice, t.locale) ?? "",
      })}
    >
      <div className="space-y-3 border-t border-[var(--line)] px-6 py-5">
        {!live ? (
          <p className="text-[0.8125rem] text-[var(--muted)]">{t("plat.billing.seats.paidOnly")}</p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-[0.8125rem] text-[var(--muted)]" id="seats-label">
                {t("plat.billing.seats.title")}
              </span>
              <div className="inline-flex items-center gap-1" role="group" aria-labelledby="seats-label">
                <Button
                  size="sm"
                  variant="secondary"
                  aria-label={t("plat.billing.seats.fewer")}
                  disabled={busy || count <= 0}
                  onClick={() => setCount((c) => Math.max(0, c - 1))}
                >
                  −
                </Button>
                <span className="min-w-[2.5rem] text-center text-[1rem] font-bold text-[var(--ink)]" aria-live="polite">
                  <bdi>{count}</bdi>
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  aria-label={t("plat.billing.seats.more")}
                  disabled={busy || count >= 490}
                  onClick={() => setCount((c) => c + 1)}
                >
                  +
                </Button>
              </div>
              <span className="text-[0.8125rem] text-[var(--ink-2)]">
                {t.rich("plat.billing.seats.total", {
                  total: <bdi>{plan.seats_included + count}</bdi>,
                  price: <bdi>{formatAgorot(seatPrice * count, t.locale)}</bdi>,
                })}
              </span>
            </div>
            <p className="text-[0.75rem] leading-5 text-[var(--muted)]">{t("plat.billing.seats.prorate")}</p>
            <NoteLine note={note} />
            <Button size="sm" onClick={() => void save()} disabled={busy || count === current}>
              {busy ? t("plat.common.updating") : t("plat.billing.seats.save")}
            </Button>
          </>
        )}
      </div>
    </SectionCard>
  );
}

// ---------------------------------------------------------------------------
// Billing profile — the customer on the tax invoice. FR-BIL-015
// ---------------------------------------------------------------------------
interface Profile {
  legal_name: string;
  tax_id: string;
  address: string;
  invoice_email: string;
}

function ProfileCard() {
  const t = useT();
  const state = useLoad<Profile>("/billing/profile");
  const [form, setForm] = useState<Profile | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);

  useEffect(() => {
    if (state.data) setForm(state.data);
  }, [state.data]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!form) return;
    setBusy(true);
    setNote(null);
    try {
      const saved = await api<Profile>("/billing/profile", { method: "PUT", json: form });
      state.setData(saved);
      setNote({ tone: "ok", text: t("plat.billing.profile.saved") });
    } catch (err) {
      setNote({ tone: "error", text: errorText(t, err, "plat.billing.saveFailed") });
    } finally {
      setBusy(false);
    }
  }

  const set = (key: keyof Profile) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => (f ? { ...f, [key]: e.target.value } : f));

  return (
    <SectionCard icon={<FileText size={17} />} title={t("plat.billing.profile.title")} subtitle={t("plat.billing.profile.subtitle")}>
      <div className="border-t border-[var(--line)] px-6 py-5">
        {state.error && !form ? (
          <LoadFailed onRetry={() => void state.reload()} />
        ) : !form ? (
          <Skeleton w="100%" h={120} r={10} />
        ) : (
          <form onSubmit={(e) => void save(e)} className="grid gap-3 sm:grid-cols-2" noValidate>
            <Field label={t("plat.billing.profile.name")} id="bp-name">
              <Input id="bp-name" value={form.legal_name} onChange={set("legal_name")} maxLength={200} autoComplete="organization" />
            </Field>
            <Field label={t("plat.billing.profile.taxId")} id="bp-tax" hint={t("plat.billing.profile.taxHint")}>
              <Input id="bp-tax" value={form.tax_id} onChange={set("tax_id")} inputMode="numeric" maxLength={12} dir="ltr" />
            </Field>
            <Field label={t("plat.billing.profile.address")} id="bp-address">
              <Input id="bp-address" value={form.address} onChange={set("address")} maxLength={300} autoComplete="street-address" />
            </Field>
            <Field label={t("plat.billing.profile.email")} id="bp-email">
              <Input id="bp-email" type="email" value={form.invoice_email} onChange={set("invoice_email")} maxLength={200} dir="ltr" />
            </Field>
            <div className="space-y-2 sm:col-span-2">
              <NoteLine note={note} />
              <Button size="sm" type="submit" disabled={busy}>
                {busy ? t("common.saving") : t("plat.billing.profile.save")}
              </Button>
            </div>
          </form>
        )}
      </div>
    </SectionCard>
  );
}

// ---------------------------------------------------------------------------
// Tax documents. FR-BIL-015
// ---------------------------------------------------------------------------
interface DocRow {
  id: string;
  kind: "invoice_receipt" | "credit_note";
  series: string;
  number: number;
  issued_at: string;
  description: string;
  gross_agorot: number;
  currency: string;
}

function DocumentsCard() {
  const t = useT();
  const state = useLoad<{ data: DocRow[]; pending: number; configured: boolean }>("/billing/tax-documents");
  const rows = state.data?.data ?? null;

  return (
    <SectionCard icon={<Download size={17} />} title={t("plat.billing.documents.title")} subtitle={t("plat.billing.documents.subtitle")}>
      <div className="border-t border-[var(--line)]">
        {state.error && !rows ? (
          <div className="px-6 py-4">
            <LoadFailed onRetry={() => void state.reload()} />
          </div>
        ) : rows === null ? (
          <div className="space-y-2 px-6 py-4">
            <Skeleton w="70%" h={12} />
            <Skeleton w="55%" h={12} />
          </div>
        ) : (
          <>
            {rows.length === 0 ? (
              <p className="px-6 py-4 text-[0.8125rem] text-[var(--muted)]">{t("plat.billing.documents.empty")}</p>
            ) : (
              <ul className="divide-y divide-[var(--line)]">
                {rows.map((d) => (
                  <li key={d.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-6 py-2.5 text-[0.8125rem]">
                    <span className="min-w-0 flex-1 text-[var(--ink-2)]">
                      {t(d.kind === "credit_note" ? "plat.billing.documents.credit" : "plat.billing.documents.invoice")}{" "}
                      <bdi dir="ltr">#{d.number}</bdi> · <bdi>{formatIsraelDate(d.issued_at, t.locale)}</bdi>
                      <span className="block truncate text-[0.75rem] text-[var(--muted)]">{d.description}</span>
                    </span>
                    <span className="font-semibold text-[var(--ink)]">
                      <bdi>
                        {d.kind === "credit_note" ? "−" : ""}
                        {formatAgorot(d.gross_agorot, t.locale)}
                      </bdi>
                    </span>
                    <a
                      href={`/billing/invoices/${d.id}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="rounded font-bold text-[var(--accent-brand)] hover:underline focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
                    >
                      {t("plat.billing.documents.view")}
                    </a>
                  </li>
                ))}
              </ul>
            )}
            {state.data && state.data.pending > 0 ? (
              <p className="border-t border-[var(--line)] px-6 py-3 text-[0.75rem] leading-5 text-[var(--muted)]">
                {t(
                  state.data.configured ? "plat.billing.documents.pending" : "plat.billing.documents.pendingUnconfigured",
                  { n: state.data.pending },
                )}
              </p>
            ) : null}
          </>
        )}
      </div>
    </SectionCard>
  );
}

// ---------------------------------------------------------------------------
// Purchases and the 14-day cancellation. FR-BIL-013
// ---------------------------------------------------------------------------
interface ChargeRow {
  id: string;
  kind: "subscription" | "topup" | "auto_recharge";
  description: string;
  amount_agorot: number;
  refunded_agorot: number;
  hours: number | null;
  paid_at: string;
  window_ends_at: string;
  refundable: boolean;
  reason: string | null;
  fee_agorot: number;
  refund_agorot: number;
  unused_seconds: number | null;
}

function PurchasesCard({ onChanged, windowDays }: { onChanged: () => void; windowDays: number }) {
  const t = useT();
  const state = useLoad<{ data: ChargeRow[] }>("/billing/charges");
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<Note>(null);
  const rows = state.data?.data ?? null;
  const money = (agorot: number) => formatAgorot(agorot, t.locale) ?? "";
  const date = (iso: string) => formatIsraelDate(iso, t.locale);

  async function refund(c: ChargeRow) {
    const consequence =
      c.kind === "subscription"
        ? t("plat.billing.purchases.consequenceSubscription")
        : t("plat.billing.purchases.consequenceHours", { hours: formatHours(c.unused_seconds ?? 0, t.locale) });
    const text = t("plat.billing.purchases.confirm", {
      refund: money(c.refund_agorot),
      fee: money(c.fee_agorot),
      consequence,
    });
    if (!window.confirm(text)) return;
    setBusy(c.id);
    setNote(null);
    try {
      const r = await api<{ refunded_agorot: number; fee_agorot: number; subscription_ended: boolean }>("/billing/refund", {
        method: "POST",
        json: { charge_id: c.id },
      });
      setNote({
        tone: "ok",
        text: t("plat.billing.purchases.refunded", {
          refund: money(r.refunded_agorot),
          fee: money(r.fee_agorot),
          ended: r.subscription_ended ? t("plat.billing.purchases.ended") : "",
        }),
      });
      await state.reload();
      refreshQuotaStatus();
      onChanged();
    } catch (err) {
      setNote({ tone: "error", text: errorText(t, err, "plat.billing.purchases.failed") });
    } finally {
      setBusy(null);
    }
  }

  const reasonText = (c: ChargeRow) =>
    c.reason === "already_refunded"
      ? t("plat.billing.purchases.reasonRefunded", { amount: money(c.refunded_agorot) })
      : c.reason === "window_closed"
        ? t("plat.billing.purchases.reasonWindow")
        : c.reason === "hours_used"
          ? t("plat.billing.purchases.reasonHours")
          : null;

  return (
    <SectionCard
      icon={<CreditCard size={17} />}
      title={t("plat.billing.purchases.title")}
      subtitle={t("plat.billing.purchases.subtitle", { days: windowDays })}
    >
      <div className="border-t border-[var(--line)]">
        {state.error && !rows ? (
          <div className="px-6 py-4">
            <LoadFailed onRetry={() => void state.reload()} />
          </div>
        ) : rows === null ? (
          <div className="space-y-2 px-6 py-4">
            <Skeleton w="70%" h={12} />
            <Skeleton w="55%" h={12} />
          </div>
        ) : rows.length === 0 ? (
          <p className="px-6 py-4 text-[0.8125rem] text-[var(--muted)]">{t("plat.billing.purchases.empty")}</p>
        ) : (
          <ul className="divide-y divide-[var(--line)]">
            {rows.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-6 py-3 text-[0.8125rem]">
                <span className="min-w-0 flex-1">
                  <span className="block text-[var(--ink)]">{c.description}</span>
                  <span className="text-[0.75rem] text-[var(--muted)]">
                    <bdi>{date(c.paid_at)}</bdi> · <bdi>{money(c.amount_agorot)}</bdi>
                    {c.refundable ? (
                      <>
                        {" "}
                        ·{" "}
                        {t.rich("plat.billing.purchases.refundable", {
                          date: <bdi>{date(c.window_ends_at)}</bdi>,
                          amount: <bdi>{money(c.refund_agorot)}</bdi>,
                        })}
                      </>
                    ) : reasonText(c) ? (
                      <> · {reasonText(c)}</>
                    ) : null}
                  </span>
                </span>
                {c.refundable ? (
                  <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void refund(c)}>
                    {busy === c.id ? t("plat.common.cancelling") : t("plat.billing.purchases.cancel")}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {note ? (
          <div className="border-t border-[var(--line)] px-6 py-3">
            <NoteLine note={note} />
          </div>
        ) : null}
      </div>
    </SectionCard>
  );
}

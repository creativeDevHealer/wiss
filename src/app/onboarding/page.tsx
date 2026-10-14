"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { OnboardingRouteLoading } from "@/components/skeletons/routes";
import { Check, ChevronDown, Mail, WhatsApp } from "@/components/icons";
import { ArtImage, HowItWorksCard, OnboardingLayout, TOTAL_STEPS } from "@/components/onboarding/OnboardingChrome";
import { VerifyEmailBanner } from "@/components/auth/VerifyEmailBanner";
import { Button } from "@/components/ui/Button";
import { zoomAccountConnectionEnabled } from "@/lib/integration-visibility";
import { GCalMark, GoogleG, OutlookMark, ZoomMark } from "@/components/icons/brands";
import { BrandLockup } from "@/lib/brand";
import { api, ApiError, useStore } from "@/lib/store";
import { checkoutTarget, openCheckout, showPaidNotice } from "@/lib/checkout";
import { toE164 } from "@/lib/phone";
import { WA_NUMBER } from "@/components/modals/shared";
import { formatAgorot, planPrice, usePlans } from "@/lib/usePlans";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";

/**
 * First run. FR-ONB-001–014.
 *
 * Nine steps, on the screens and in the order of the reference design: name,
 * meeting defaults, role, platforms, delivery, how you heard of us, calendar,
 * a line about the business, and the Pro trial. Underneath the design:
 *
 *   - Resumable (FR-ONB-008): the step and the answers are saved server-side
 *     on every move, so the OAuth round trip, a reload or a second device
 *     resumes at the same step. The connect buttons pass return_to so the
 *     provider sends the person back here, not to settings (C18).
 *   - The meeting defaults: join every calendar meeting (FR-ONB-004) and send
 *     summaries to all participants, as the reference screen does; the first
 *     send to everyone is held for the owner's confirmation (FR-DLV-003).
 *   - Role has a free-text fallback (FR-ONB-006) and seeds the assistant only
 *     as drafts (FR-ONB-007, done server-side with the completion write). The
 *     business line is kept the same way: a draft no prompt reads until it is
 *     confirmed on the assistant page.
 *   - WhatsApp needs an explicit consent tick and accepts the number as people
 *     type it (FR-ONB-009, FR-DLV-021).
 *   - The last step records the plan choice as well as completing, so the
 *     dashboard's PlanChoicePrompt does not ask again. The trial is card-gated:
 *     its button opens the payment dialog over this step, and onboarding
 *     completes (and the dashboard, with its tour, follows) only once it is
 *     paid. Basic is a full button beside it, not a link (FR-ONB-013).
 */

const STEPS = ["name", "defaults", "role", "connect", "delivery", "source", "calendar", "about", "trial"] as const;
type StepKey = (typeof STEPS)[number];

/** One scene per step, as in the reference; the calendar and "about" steps reuse two. */
const ART: Record<Exclude<StepKey, "trial">, string> = {
  name: "/onboarding/step1.webp",
  defaults: "/onboarding/step2.webp",
  role: "/onboarding/step3.webp",
  connect: "/landing/step-calendar.webp",
  delivery: "/landing/feature-assistant.webp",
  source: "/onboarding/step6.webp",
  calendar: "/onboarding/step7.webp",
  about: "/landing/feature-assistant.webp",
};

const ROLE_KEYS = [
  "sales",
  "product",
  "engineering",
  "marketing",
  "hr",
  "success",
  "finance",
  "management",
  "student",
  "freelancer",
  "other",
] as const;
type RoleKey = (typeof ROLE_KEYS)[number];

const SOURCE_KEYS = ["search", "friend", "social", "linkedin", "article", "ad", "other"] as const;

const TRIAL_FEATURES = ["assistant", "video", "team", "hours"] as const;

type Recipients = "owner_only" | "owner_and_organiser" | "all_participants";

interface Answers {
  display_name: string;
  role_key: RoleKey | "";
  role_other: string;
  join_mode: "all" | "none";
  recipients: Recipients;
  deliver_email: boolean;
  deliver_whatsapp: boolean;
  whatsapp_saved: boolean;
  company_description: string;
  attribution: string;
  attribution_other: string;
}

interface MeLite {
  user: {
    email: string;
    display_name: string;
    email_verified?: boolean;
    company_description?: string | null;
    onboarding_state?: { step?: number; answers?: Partial<Answers> } | null;
  };
  preferences: {
    join_mode?: string;
    recipients?: string;
    deliver_email?: boolean;
    deliver_whatsapp?: boolean;
    phone_set?: boolean;
  } | null;
  integrations: { kind: string; connected: boolean }[];
}

function initialAnswers(me: MeLite): Answers {
  const saved = me.user.onboarding_state?.answers ?? {};
  const prefs = me.preferences ?? {};
  const base: Answers = {
    display_name: me.user.display_name ?? "",
    role_key: "",
    role_other: "",
    // FR-ONB-004: join every calendar meeting by default.
    join_mode: prefs.join_mode === "none" ? "none" : "all",
    // All participants, as on the reference screen (2.jpg). A new account is
    // provisioned with "owner_only", which is not a choice anyone made, so it
    // does not hold the default back. The first send to everyone still waits
    // for the owner to confirm the address list (FR-DLV-003).
    recipients: prefs.recipients === "owner_and_organiser" ? prefs.recipients : "all_participants",
    deliver_email: prefs.deliver_email ?? true,
    deliver_whatsapp: prefs.deliver_whatsapp ?? false,
    whatsapp_saved: !!prefs.deliver_whatsapp,
    company_description: me.user.company_description ?? "",
    attribution: "",
    attribution_other: "",
  };
  const merged = { ...base };
  for (const key of Object.keys(base) as (keyof Answers)[]) {
    const value = saved[key];
    if (typeof value === typeof base[key]) (merged as Record<string, unknown>)[key] = value;
  }
  if (merged.role_key && !(ROLE_KEYS as readonly string[]).includes(merged.role_key)) merged.role_key = "";
  return merged;
}

function Heading({ title, sub, focus }: { title: string; sub?: string; focus: boolean }) {
  const ref = useRef<HTMLHeadingElement>(null);
  // Every step mounts its own heading. Once the person has moved, focus lands
  // on it so the new step is announced; the first screen keeps its autofocus.
  useEffect(() => {
    if (focus) ref.current?.focus();
  }, [focus]);
  return (
    <div className="text-center">
      <h1
        ref={ref}
        tabIndex={-1}
        className="text-[1.5rem] font-extrabold leading-8 tracking-tight text-[var(--ink)] outline-none"
      >
        {title}
      </h1>
      {sub ? <p className="mt-1 text-[0.875rem] leading-6 text-[var(--muted)]">{sub}</p> : null}
    </div>
  );
}

function Select({
  id,
  value,
  onChange,
  options,
}: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <div className="relative">
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="field field-outline appearance-none rounded-xl pe-10 font-medium"
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <ChevronDown
        size={12}
        variant="Bold"
        className="pointer-events-none absolute inset-y-0 end-3.5 my-auto text-[var(--faint)]"
      />
    </div>
  );
}

/** The `.chip` pill with its state exposed, for the role and "how did you hear" choices. */
function OptionChip({ selected, onClick, children }: { selected: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} data-selected={selected} aria-pressed={selected} className="chip">
      {selected ? <Check size={15} variant="Bold" className="text-[var(--accent-brand)]" /> : null}
      {children}
    </button>
  );
}

/** A delivery channel. Both can be on at once, so each is a checkbox, drawn as the design's card. */
function DeliveryCard({
  icon,
  title,
  description,
  selected,
  onClick,
  tone,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  selected: boolean;
  onClick: () => void;
  tone: "brand" | "green";
}) {
  // Mixed from the theme's own tokens, as RadioCard does, so dark theme holds.
  const on =
    tone === "green"
      ? "border-[color-mix(in_oklab,var(--color-ok)_45%,var(--surface))] bg-[color-mix(in_oklab,var(--color-ok)_10%,var(--surface))]"
      : "border-[var(--color-brand-300)] bg-[var(--tint-brand)]";
  const mark =
    tone === "green"
      ? "border-[var(--color-ok)] text-[var(--color-ok)]"
      : "border-[var(--color-brand-400)] text-[var(--accent-brand)]";
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={selected}
      onClick={onClick}
      className={`flex w-full items-center gap-3 rounded-xl border p-3.5 text-start transition-all focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] ${
        selected ? on : "border-[var(--line-strong)] bg-[var(--surface)] hover:border-[var(--color-brand-300)]"
      }`}
    >
      <span className="shrink-0">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-[0.9375rem] font-medium text-[var(--ink)]">{title}</span>
        <span className="block text-[0.8125rem] text-[var(--muted)]">{description}</span>
      </span>
      <span
        aria-hidden="true"
        className={`grid size-5 shrink-0 place-items-center rounded-full border ${
          selected ? mark : "border-[var(--line-strong)]"
        }`}
      >
        {selected ? <Check size={12} variant="Bold" /> : null}
      </span>
    </button>
  );
}

function PlatformButton({
  icon,
  label,
  connected,
  busy,
  disabled,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  connected: boolean;
  busy: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  const t = useT();
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      // The visible label is the platform's name; the name read out says what the button does.
      aria-label={connected ? undefined : t("onboarding.connect.connectLabel", { name: label })}
      className={`flex h-15 w-full items-center gap-4 rounded-xl border ps-5 pe-4 text-[0.9375rem] transition focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] ${
        connected
          ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)] text-[var(--accent-brand-strong)]"
          : "border-[var(--line-strong)] bg-[var(--surface)] text-[var(--ink-2)] hover:border-[var(--color-brand-300)] disabled:opacity-70"
      }`}
    >
      {icon}
      <bdi className="flex-1 text-start">{label}</bdi>
      {connected ? (
        <span className="inline-flex items-center gap-1.5 text-[0.8125rem] font-medium">
          <Check size={16} variant="Bold" className="text-[var(--color-ok)]" />
          {t("onboarding.connect.connected")}
        </span>
      ) : busy ? (
        <span className="text-[0.8125rem] text-[var(--muted)]">{t("onboarding.connect.connecting")}</span>
      ) : null}
    </button>
  );
}

function TextButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="mx-auto block rounded text-[0.8125rem] text-[var(--muted)] hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
    >
      {children}
    </button>
  );
}

/** The trial timeline, with Pro's price read from app.plans (C6) once it resolves. */
function TrialArt() {
  const t = useT();
  const { byCode } = usePlans();
  const pro = byCode("pro");
  // No made-up figure while the plans load or if they fail: the card says the
  // subscription continues at Pro's price without naming one.
  const price = pro ? formatAgorot(planPrice(pro, "monthly"), t.locale) : null;
  return <HowItWorksCard price={price} />;
}

function OnboardingFlow({
  me,
  next,
  trialPaid,
  onHandOff,
}: {
  me: MeLite;
  next: string | null;
  /** Back from a payment that left the page (?trial=paid): finish onboarding now. */
  trialPaid: boolean;
  onHandOff: () => void;
}) {
  const t = useT();
  const router = useRouter();
  const store = useStore();

  const savedStep = me.user.onboarding_state?.step ?? 1;
  const [index, setIndex] = useState(() => Math.min(Math.max(savedStep - 1, 0), STEPS.length - 1));
  const [moved, setMoved] = useState(false);
  const [a, setA] = useState<Answers>(() => initialAnswers(me));
  const [saveError, setSaveError] = useState(false);
  const [verified, setVerified] = useState(me.user.email_verified !== false);

  const [phone, setPhone] = useState("");
  const [consent, setConsent] = useState(false);
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [consentError, setConsentError] = useState<string | null>(null);
  const [deliveryError, setDeliveryError] = useState<string | null>(null);
  const [savingDelivery, setSavingDelivery] = useState(false);

  const [connecting, setConnecting] = useState<string | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);

  const [finishing, setFinishing] = useState<"trial" | "free" | null>(null);
  const [finishError, setFinishError] = useState<string | null>(null);

  const step = STEPS[index];
  const patch = (p: Partial<Answers>) => setA((prev) => ({ ...prev, ...p }));

  const persist = useCallback(async (stepIndex: number, answers: Answers) => {
    try {
      await api("/onboarding/progress", { method: "PUT", json: { step: stepIndex + 1, answers } });
      setSaveError(false);
    } catch {
      setSaveError(true);
    }
  }, []);

  function go(to: number, answers: Answers = a) {
    const clamped = Math.min(Math.max(to, 0), STEPS.length - 1);
    setIndex(clamped);
    setMoved(true);
    setConnectError(null);
    void persist(clamped, answers);
  }

  const connected = (kind: "google_calendar" | "zoom" | "microsoft") =>
    store.integrations[kind]?.connected || me.integrations.some((i) => i.kind === kind && i.connected);

  async function connect(kind: "google_calendar" | "zoom" | "microsoft") {
    setConnecting(kind);
    setConnectError(null);
    // Saved before leaving, so the provider's return lands on this same step.
    await persist(index, a);
    try {
      const r = await api<{ authorize_url: string }>(
        `/integrations/${kind}/connect?next=${encodeURIComponent("/onboarding")}`,
        { method: "POST", json: { return_to: "/onboarding" } },
      );
      window.location.href = r.authorize_url;
    } catch (err) {
      setConnecting(null);
      setConnectError(
        err instanceof ApiError && err.code === "not_configured"
          ? t("onboarding.connect.notConfigured")
          : t("onboarding.connect.failed"),
      );
    }
  }

  async function saveDelivery() {
    setDeliveryError(null);
    setPhoneError(null);
    setConsentError(null);
    const hadWhatsapp = !!me.preferences?.deliver_whatsapp || a.whatsapp_saved;

    let e164: string | null = null;
    if (a.deliver_whatsapp) {
      const typed = phone.trim();
      e164 = typed ? toE164(typed) : null;
      if ((typed && !e164) || (!typed && !me.preferences?.phone_set)) {
        setPhoneError(t("onboarding.delivery.phoneInvalid"));
        return;
      }
      if (!consent && !(hadWhatsapp && !typed)) {
        setConsentError(t("onboarding.delivery.consentRequired"));
        return;
      }
    }

    setSavingDelivery(true);
    try {
      await api("/preferences", {
        method: "PATCH",
        json: {
          deliver_email: a.deliver_email,
          ...(a.deliver_whatsapp
            ? {
                deliver_whatsapp: true,
                ...(e164 ? { phone_e164: e164 } : {}),
                // Only a tick is consent evidence. Re-saving the number already
                // on file without one keeps its consent and claims no new one.
                ...(consent ? { whatsapp_consent: true } : {}),
                consent_surface: "onboarding",
              }
            : hadWhatsapp
              ? { deliver_whatsapp: false }
              : {}),
        },
      });
      const updated = { ...a, whatsapp_saved: a.deliver_whatsapp };
      setA(updated);
      go(index + 1, updated);
    } catch (err) {
      const code = err instanceof ApiError ? (err.meta as { code?: string }).code : undefined;
      if (code === "invalid_phone" || code === "phone_required") setPhoneError(t("onboarding.delivery.phoneInvalid"));
      else if (code === "consent_required") setConsentError(t("onboarding.delivery.consentRequired"));
      else setDeliveryError(t("onboarding.delivery.saveFailed"));
    } finally {
      setSavingDelivery(false);
    }
  }

  /**
   * Completes onboarding with the plan choice: the answers, the choice (so
   * PlanChoicePrompt does not ask again), and the hand-off to the next page.
   */
  async function complete(choice: "trial" | "free") {
    const roleTag =
      a.role_key === "other"
        ? a.role_other.trim() || t("onboarding.role.options.other")
        : a.role_key
          ? t(`onboarding.role.options.${a.role_key}` as TKey)
          : undefined;
    // Stored as a stable key, read only in aggregate (FR-ONB-010).
    const attribution =
      a.attribution === "other"
        ? `other:${a.attribution_other.trim()}`.slice(0, 120)
        : a.attribution || undefined;
    await api("/onboarding", {
      method: "POST",
      json: {
        display_name: a.display_name.trim(),
        ...(a.role_key ? { role_key: a.role_key } : {}),
        ...(roleTag ? { role_tag: roleTag } : {}),
        recipients: a.recipients,
        join_mode: a.join_mode,
        ...(attribution ? { attribution } : {}),
        ...(a.company_description.trim() ? { company_description: a.company_description.trim() } : {}),
      },
    });
    // Onboarding is already complete here, so a failure must not strand the
    // person on this screen: the prompt will simply ask later.
    await api("/onboarding/plan-choice", { method: "POST", json: { choice } }).catch(() => {});
    // The refresh below marks onboarding done, and the gate would then send a
    // finished account to its default page; this flow says where to go.
    onHandOff();
    await store.refresh();
  }

  /** The free plan: complete, and on to the dashboard (or `next`). */
  async function finishFree() {
    setFinishing("free");
    setFinishError(null);
    try {
      await complete("free");
      router.push(next ?? "/dashboard");
    } catch {
      setFinishError(t("onboarding.trial.finishFailed"));
      setFinishing(null);
    }
  }

  /**
   * The Pro trial is paid for here, in the payment dialog over this step.
   * Nothing is completed and nothing moves until it is paid: closed unpaid,
   * the step stays as it was, with both choices still open. A payment that
   * leaves the page (a bank redirect) comes back to /onboarding?trial=paid and
   * finishes the same way (`trialPaid`).
   */
  function startTrial() {
    setFinishError(null);
    const target = checkoutTarget("/checkout?plan=pro");
    if (!target) return;
    openCheckout({
      kind: "plan",
      ...target,
      returnTo: "/onboarding?trial=paid",
      onPaid: () => void finishPaidTrial(),
    });
  }

  /** Paid: onboarding completes, and the dashboard (where the tour starts) follows. */
  async function finishPaidTrial() {
    setFinishing("trial");
    setFinishError(null);
    try {
      await complete("trial");
      router.push(next ?? "/dashboard");
    } catch {
      setFinishError(t("onboarding.trial.finishFailed"));
      setFinishing(null);
    }
  }

  // Back from a redirected payment: say so, clean the address, and finish.
  const returned = useRef(false);
  useEffect(() => {
    if (!trialPaid || returned.current) return;
    returned.current = true;
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete("trial");
      window.history.replaceState(window.history.state, "", url.toString());
    } catch {
      /* the address keeps its marker; finishing does not depend on it */
    }
    showPaidNotice("plan");
    void finishPaidTrial();
    // Once, on arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trialPaid]);

  const back = index > 0 ? () => go(index - 1) : undefined;
  const forward = () => go(index + 1);
  const calendarConnected = connected("google_calendar") || connected("microsoft");

  return (
    <OnboardingLayout
      step={index + 1}
      total={TOTAL_STEPS}
      onBack={back}
      art={step === "trial" ? <TrialArt /> : <ArtImage src={ART[step]} priority={index === 0} />}
      artDecorative={step !== "trial"}
    >
      {saveError ? (
        <p role="status" className="mb-4 rounded-lg bg-[var(--color-warn-soft)] px-3 py-2 text-[0.75rem] text-[var(--ink-2)]">
          {t("onboarding.saveFailed")}
        </p>
      ) : null}

      {step === "name" && (
        <form
          className="space-y-5"
          onSubmit={(e) => {
            e.preventDefault();
            if (a.display_name.trim()) forward();
          }}
        >
          <div className="text-center">
            <Heading focus={moved} title={t("onboarding.name.title")} />
            <label htmlFor="ob-name" className="mt-2 block text-[0.875rem] text-[var(--ink)]">
              {t("onboarding.name.label")}
            </label>
            <input
              id="ob-name"
              className="field field-outline mt-1.5 rounded-xl text-center font-medium"
              value={a.display_name}
              onChange={(e) => patch({ display_name: e.target.value })}
              placeholder={t("onboarding.name.placeholder")}
              maxLength={120}
              autoFocus
            />
          </div>
          <Button block type="submit" disabled={!a.display_name.trim()}>
            {t("onboarding.name.cta")}
          </Button>
        </form>
      )}

      {step === "defaults" && (
        <div className="space-y-5">
          <Heading focus={moved} title={t("onboarding.defaults.title")} sub={t("onboarding.defaults.sub")} />
          <div className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="ob-join" className="block text-[0.875rem] font-medium text-[var(--ink)]">
                {t("onboarding.defaults.joinLabel")}
              </label>
              <Select
                id="ob-join"
                value={a.join_mode}
                onChange={(v) => patch({ join_mode: v === "none" ? "none" : "all" })}
                options={[
                  { value: "all", label: t("onboarding.defaults.joinAll") },
                  { value: "none", label: t("onboarding.defaults.joinNone") },
                ]}
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="ob-recipients" className="block text-[0.875rem] font-medium text-[var(--ink)]">
                {t("onboarding.defaults.recipientsLabel")}
              </label>
              <Select
                id="ob-recipients"
                value={a.recipients}
                onChange={(v) => patch({ recipients: v as Recipients })}
                options={[
                  { value: "owner_only", label: t("onboarding.defaults.toMe") },
                  { value: "owner_and_organiser", label: t("onboarding.defaults.toOrganiser") },
                  { value: "all_participants", label: t("onboarding.defaults.toEveryone") },
                ]}
              />
            </div>
          </div>
          <Button block onClick={forward}>
            {t("common.next")}
          </Button>
        </div>
      )}

      {step === "role" && (
        <div className="space-y-5">
          <Heading focus={moved} title={t("onboarding.role.title")} sub={t("onboarding.role.sub")} />
          <div className="flex flex-wrap justify-center gap-2" role="group" aria-label={t("onboarding.role.title")}>
            {ROLE_KEYS.map((r) => (
              <OptionChip key={r} selected={a.role_key === r} onClick={() => patch({ role_key: r })}>
                {t(`onboarding.role.options.${r}` as TKey)}
              </OptionChip>
            ))}
          </div>
          {a.role_key === "other" ? (
            <div className="space-y-1.5 animate-fade-up">
              <label htmlFor="ob-role-other" className="block text-[0.8125rem] font-medium text-[var(--ink-2)]">
                {t("onboarding.role.otherLabel")}
              </label>
              <input
                id="ob-role-other"
                className="field field-outline rounded-xl"
                maxLength={120}
                placeholder={t("onboarding.role.otherPlaceholder")}
                value={a.role_other}
                onChange={(e) => patch({ role_other: e.target.value })}
              />
            </div>
          ) : null}
          <Button block onClick={forward} disabled={!a.role_key || (a.role_key === "other" && !a.role_other.trim())}>
            {t("common.next")}
          </Button>
        </div>
      )}

      {step === "connect" && (
        <div className="space-y-5">
          <Heading focus={moved} title={t("onboarding.connect.title")} sub={t("onboarding.connect.sub")} />
          <div className="mx-auto max-w-[20rem] space-y-3">
            {/* The calendar connection is what finds Meet (and other) links, so it is named for the calendar. */}
            <PlatformButton
              icon={<GCalMark size={26} />}
              label={t("onboarding.connect.googleCalendar")}
              connected={connected("google_calendar")}
              busy={connecting === "google_calendar"}
              disabled={connected("google_calendar") || connecting !== null}
              onClick={() => void connect("google_calendar")}
            />
            {zoomAccountConnectionEnabled ? (
              <PlatformButton
                icon={<ZoomMark size={22} />}
                label={t("onboarding.connect.zoom")}
                connected={connected("zoom")}
                busy={connecting === "zoom"}
                disabled={connected("zoom") || connecting !== null}
                onClick={() => void connect("zoom")}
              />
            ) : null}
            <PlatformButton
              icon={<OutlookMark size={24} />}
              label={t("onboarding.connect.outlook")}
              connected={connected("microsoft")}
              busy={connecting === "microsoft"}
              disabled={connected("microsoft") || connecting !== null}
              onClick={() => void connect("microsoft")}
            />
          </div>
          {connectError ? (
            <p role="alert" className="text-center text-[0.8125rem] text-[var(--color-danger)]">
              {connectError}
            </p>
          ) : null}
          <Button block className="mt-3" onClick={forward}>
            {t("common.next")}
          </Button>
        </div>
      )}

      {step === "delivery" && (
        <form
          className="space-y-5"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void saveDelivery();
          }}
        >
          <Heading focus={moved} title={t("onboarding.delivery.title")} sub={t("onboarding.delivery.sub")} />
          <div className="mx-auto w-full max-w-[20rem] space-y-5">
            <div className="space-y-3" role="group" aria-label={t("onboarding.delivery.title")}>
              <DeliveryCard
                icon={
                  <span className="grid size-9 place-items-center rounded-lg bg-[var(--tint-brand-strong)]">
                    <Mail size={19} className="text-[var(--accent-brand)]" />
                  </span>
                }
                title={t("onboarding.delivery.email")}
                description={t("onboarding.delivery.emailDesc")}
                selected={a.deliver_email}
                onClick={() => patch({ deliver_email: !a.deliver_email })}
                tone="brand"
              />
              <DeliveryCard
                icon={
                  // The same tile as email beside it, in WhatsApp's green, not the full logo.
                  <span className="grid size-9 place-items-center rounded-lg bg-[color-mix(in_oklab,#25D366_16%,var(--surface))]">
                    <WhatsApp size={19} className="text-[#1DA851]" />
                  </span>
                }
                title={t("onboarding.delivery.whatsapp")}
                description={t("onboarding.delivery.whatsappDesc")}
                selected={a.deliver_whatsapp}
                onClick={() => patch({ deliver_whatsapp: !a.deliver_whatsapp })}
                tone="green"
              />
            </div>
            {a.deliver_whatsapp ? (
              <div className="space-y-2 animate-fade-up">
                <input
                  id="ob-phone"
                  className="field field-outline rounded-xl text-center"
                  placeholder={me.preferences?.phone_set ? "•••••••••" : t("onboarding.delivery.phonePlaceholder")}
                  aria-label={t("onboarding.delivery.phoneLabel")}
                  inputMode="tel"
                  autoComplete="tel"
                  aria-invalid={!!phoneError}
                  aria-describedby="ob-phone-error"
                  value={phone}
                  onChange={(e) => {
                    setPhone(e.target.value);
                    setPhoneError(null);
                  }}
                />
                <p id="ob-phone-error" role="alert" className="text-[0.75rem] text-[var(--color-danger)] empty:hidden">
                  {phoneError ?? ""}
                </p>
                {/* FR-DLV-021: WhatsApp is opt-in, ticked by the person, never pre-checked. */}
                <label className="flex cursor-pointer items-start gap-2 text-start text-[0.75rem] leading-5 text-[var(--muted)]">
                  <input
                    type="checkbox"
                    checked={consent}
                    onChange={(e) => {
                      setConsent(e.target.checked);
                      setConsentError(null);
                    }}
                    aria-describedby="ob-consent-error"
                    className="mt-0.5 size-3.5 shrink-0 accent-[var(--color-brand-600)]"
                  />
                  <span>{t("onboarding.delivery.consent", { number: WA_NUMBER })}</span>
                </label>
                <p id="ob-consent-error" role="alert" className="text-[0.75rem] text-[var(--color-danger)] empty:hidden">
                  {consentError ?? ""}
                </p>
              </div>
            ) : null}
          </div>
          {!a.deliver_email && !a.deliver_whatsapp ? (
            <p className="text-center text-[0.75rem] text-[var(--muted)]">{t("onboarding.delivery.noneSelected")}</p>
          ) : null}
          {deliveryError ? (
            <p role="alert" className="text-center text-[0.8125rem] text-[var(--color-danger)]">
              {deliveryError}
            </p>
          ) : null}
          <div className="space-y-2">
            <Button block type="submit" disabled={savingDelivery}>
              {savingDelivery ? t("onboarding.delivery.saving") : t("common.next")}
            </Button>
            <TextButton onClick={forward}>{t("onboarding.delivery.skip")}</TextButton>
          </div>
        </form>
      )}

      {step === "source" && (
        <div className="space-y-5">
          <Heading focus={moved} title={t("onboarding.source.title")} sub={t("onboarding.source.sub")} />
          <div className="flex flex-wrap justify-center gap-2" role="group" aria-label={t("onboarding.source.title")}>
            {SOURCE_KEYS.map((s) => (
              <OptionChip
                key={s}
                selected={a.attribution === s}
                onClick={() => patch({ attribution: a.attribution === s ? "" : s })}
              >
                {t(`onboarding.source.options.${s}` as TKey)}
              </OptionChip>
            ))}
          </div>
          {a.attribution === "other" ? (
            <input
              className="field field-outline rounded-xl animate-fade-up"
              aria-label={t("onboarding.source.otherLabel")}
              placeholder={t("onboarding.source.otherLabel")}
              maxLength={100}
              value={a.attribution_other}
              onChange={(e) => patch({ attribution_other: e.target.value })}
            />
          ) : null}
          <div className="space-y-2">
            <Button block onClick={forward}>
              {t("common.next")}
            </Button>
            {/* FR-ONB-010: skippable — skipping leaves no answer behind. */}
            <TextButton
              onClick={() => {
                const updated = { ...a, attribution: "", attribution_other: "" };
                setA(updated);
                go(index + 1, updated);
              }}
            >
              {t("onboarding.source.skip")}
            </TextButton>
          </div>
        </div>
      )}

      {step === "calendar" && (
        <div className="space-y-5 text-center">
          <div className="flex justify-center">
            <GCalMark size={60} />
          </div>
          <Heading focus={moved} title={t("onboarding.calendar.title")} sub={t("onboarding.calendar.sub")} />
          <div className="mx-auto max-w-[20rem] pt-3">
            {/* Already connected from the platforms step: carry on rather than start OAuth again. */}
            <Button
              block
              className="min-h-11"
              disabled={connecting !== null}
              iconEnd={
                calendarConnected ? (
                  <Check size={17} variant="Bold" />
                ) : (
                  <span className="inline-flex brightness-0 invert">
                    <GoogleG size={18} />
                  </span>
                )
              }
              onClick={calendarConnected ? forward : () => void connect("google_calendar")}
            >
              {calendarConnected
                ? t("onboarding.calendar.connectedCta")
                : connecting === "google_calendar"
                  ? t("onboarding.connect.connecting")
                  : t("onboarding.calendar.cta")}
            </Button>
          </div>
          {connectError ? (
            <p role="alert" className="text-[0.8125rem] text-[var(--color-danger)]">
              {connectError}
            </p>
          ) : null}
          {!calendarConnected ? <TextButton onClick={forward}>{t("onboarding.calendar.later")}</TextButton> : null}
        </div>
      )}

      {step === "about" && (
        <div className="space-y-5">
          <Heading focus={moved} title={t("onboarding.about.title")} sub={t("onboarding.about.sub")} />
          <div className="space-y-1">
            <label htmlFor="ob-about" className="block text-[0.875rem] font-medium text-[var(--ink)]">
              {t("onboarding.about.label")} <span className="text-[var(--muted)]">{t("onboarding.about.optional")}</span>
            </label>
            <textarea
              id="ob-about"
              rows={1}
              className="field field-outline min-h-[3.75rem] rounded-xl"
              maxLength={2000}
              placeholder={t("onboarding.about.placeholder")}
              value={a.company_description}
              onChange={(e) => patch({ company_description: e.target.value })}
            />
          </div>
          <Button block onClick={forward}>
            {a.company_description.trim() ? t("common.next") : t("onboarding.about.skip")}
          </Button>
        </div>
      )}

      {step === "trial" && (
        <div className="space-y-5 text-center">
          <div className="flex justify-center">
            <BrandLockup size={58} />
          </div>
          <Heading focus={moved} title={t("onboarding.trial.title")} sub={t("onboarding.trial.sub")} />
          {!verified ? (
            <div className="space-y-2">
              <p className="text-[0.8125rem] text-[var(--ink-2)]">{t("onboarding.trial.unverified")}</p>
              <VerifyEmailBanner email={me.user.email} onVerified={() => setVerified(true)} />
            </div>
          ) : null}
          <div className="space-y-5 px-5">
            <ul className="space-y-2.5 text-start">
              {TRIAL_FEATURES.map((f) => (
                <li key={f} className="flex items-center gap-2.5 text-[0.875rem] leading-5 text-[var(--ink)]">
                  <Check size={17} variant="Bold" className="shrink-0 text-[var(--color-brand-300)]" />
                  {t(`onboarding.trial.features.${f}` as TKey)}
                </li>
              ))}
            </ul>
            <div className="space-y-2">
              <Button block className="min-h-11" disabled={finishing !== null} onClick={startTrial}>
                {finishing === "trial" ? t("onboarding.trial.finishing") : t("onboarding.trial.start")}
              </Button>
              {/* FR-ONB-013: the free path is a full button, not a de-emphasised link. */}
              <Button
                block
                variant="secondary"
                className="min-h-11"
                disabled={finishing !== null}
                onClick={() => void finishFree()}
              >
                {finishing === "free" ? t("onboarding.trial.finishing") : t("onboarding.trial.basic")}
              </Button>
              <p className="text-[0.75rem] leading-5 text-[var(--muted)]">{t("onboarding.trial.basicNote")}</p>
            </div>
            {finishError ? (
              <p role="alert" className="text-[0.8125rem] text-[var(--color-danger)]">
                {finishError}
              </p>
            ) : null}
          </div>
        </div>
      )}
    </OnboardingLayout>
  );
}

function safeNext(raw: string | null): string | null {
  return raw && raw.startsWith("/") && !raw.startsWith("//") && !raw.startsWith("/\\") && !raw.startsWith("/onboarding")
    ? raw
    : null;
}

/**
 * Mounts the flow only once the store has resolved /me and the saved progress
 * has been read. Every answer is seeded once from that, so mounting earlier
 * would freeze defaults into the form.
 */
function OnboardingGate() {
  const t = useT();
  const { ready, signedIn, onboardingDone } = useStore();
  const router = useRouter();
  const params = useSearchParams();
  const next = safeNext(params.get("next"));
  const [me, setMe] = useState<MeLite | null>(null);
  const [loadError, setLoadError] = useState(false);
  // Set by the flow as it finishes: it is navigating to its own destination,
  // which this gate must not overrule.
  const [handingOff, setHandingOff] = useState(false);

  // An account that has finished onboarding does not do it again, however it
  // arrived here — a stale link, the back button, a new device (where /me has
  // now set the cookie middleware looks for).
  useEffect(() => {
    if (ready && onboardingDone && !handingOff) router.replace(next ?? "/dashboard");
    if (ready && !signedIn) router.replace("/login?next=/onboarding");
  }, [ready, signedIn, onboardingDone, handingOff, next, router]);

  const load = useCallback(() => {
    setLoadError(false);
    api<MeLite>("/me")
      .then(setMe)
      .catch(() => setLoadError(true));
  }, []);

  useEffect(() => {
    if (ready && signedIn && !onboardingDone) load();
  }, [ready, signedIn, onboardingDone, load]);

  if (loadError) {
    return (
      <main id="main" className="grid min-h-dvh place-items-center px-6">
        <div role="alert" className="max-w-sm space-y-3 text-center">
          <p className="text-[0.9375rem] text-[var(--ink-2)]">{t("errors.generic")}</p>
          <Button onClick={load}>{t("common.retry")}</Button>
        </div>
      </main>
    );
  }
  if (!ready || onboardingDone || !signedIn || !me) return <OnboardingRouteLoading />;
  return (
    <OnboardingFlow
      me={me}
      next={next}
      trialPaid={params.get("trial") === "paid"}
      onHandOff={() => setHandingOff(true)}
    />
  );
}

export default function OnboardingPage() {
  return (
    <Suspense fallback={<OnboardingRouteLoading />}>
      <OnboardingGate />
    </Suspense>
  );
}

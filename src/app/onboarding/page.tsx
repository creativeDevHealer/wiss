"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { OnboardingRouteLoading } from "@/components/skeletons/routes";
import { Check, ChevronDown, CloudUpload, Link2, Mail, Mic } from "@/components/icons";
import { ArtImage, OnboardingLayout, TOTAL_STEPS } from "@/components/onboarding/OnboardingChrome";
import { VerifyEmailBanner } from "@/components/auth/VerifyEmailBanner";
import { Button } from "@/components/ui/Button";
import { Chip, RadioCard } from "@/components/ui/primitives";
import { GCalMark, WhatsAppMark, ZoomMark } from "@/components/icons/brands";
import { api, ApiError, useStore } from "@/lib/store";
import { toE164 } from "@/lib/phone";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";

/**
 * First run. FR-ONB-001–014.
 *
 * Seven steps in a defensible order — name, role, meeting defaults, calendar
 * and platforms, delivery channels, a little about you, and the first capture.
 * What changed from the benchmark, each for a stated reason:
 *
 *   - Resumable (FR-ONB-008): the step and the answers are saved server-side
 *     on every move, so the OAuth round trip, a reload or a second device
 *     resumes at the same step. The connect buttons pass return_to so the
 *     provider sends the person back here, not to settings (C18).
 *   - The calendar is asked for once, here (FR-ONB-014).
 *   - Role has a free-text fallback (FR-ONB-006) and seeds the assistant only
 *     as drafts (FR-ONB-007, done server-side with the completion write).
 *   - WhatsApp needs an explicit consent tick and accepts the number as people
 *     type it (FR-ONB-009).
 *   - It ends on the first capture, with no card wall (FR-ONB-012); the plan
 *     choice comes after the first summary (PlanChoicePrompt, C10).
 */

const STEPS = ["name", "role", "defaults", "connect", "delivery", "about", "capture"] as const;
type StepKey = (typeof STEPS)[number];

const ART: Record<StepKey, string> = {
  name: "/onboarding/step1.webp",
  role: "/onboarding/step3.webp",
  defaults: "/onboarding/step2.webp",
  connect: "/onboarding/step4.webp",
  delivery: "/onboarding/step5.webp",
  about: "/onboarding/step8.webp",
  capture: "/onboarding/step7.webp",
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
  company_name: string;
  company_description: string;
  attribution: string;
  attribution_other: string;
}

interface MeLite {
  user: {
    email: string;
    display_name: string;
    email_verified?: boolean;
    company_name?: string | null;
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
    // FR-ONB-005: only me, never "everyone", for someone who has not seen a summary.
    recipients:
      prefs.recipients === "owner_and_organiser" || prefs.recipients === "all_participants"
        ? prefs.recipients
        : "owner_only",
    deliver_email: prefs.deliver_email ?? true,
    deliver_whatsapp: prefs.deliver_whatsapp ?? false,
    whatsapp_saved: !!prefs.deliver_whatsapp,
    company_name: me.user.company_name ?? "",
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

function Heading({ title, sub, focusKey }: { title: string; sub?: string; focusKey: string }) {
  const ref = useRef<HTMLHeadingElement>(null);
  const first = useRef(true);
  // Moving between steps announces the new one: focus lands on its heading.
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    ref.current?.focus();
  }, [focusKey]);
  return (
    <div className="text-center">
      <h1
        ref={ref}
        tabIndex={-1}
        className="text-[1.5rem] font-extrabold leading-8 tracking-tight text-[var(--ink)] outline-none"
      >
        {title}
      </h1>
      {sub ? <p className="mt-1.5 text-[0.875rem] leading-6 text-[var(--muted)]">{sub}</p> : null}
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
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className="field appearance-none pe-10 font-medium">
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <ChevronDown size={17} className="pointer-events-none absolute inset-y-0 end-3 my-auto text-[var(--faint)]" />
    </div>
  );
}

function OnboardingFlow({ me, next }: { me: MeLite; next: string | null }) {
  const t = useT();
  const router = useRouter();
  const store = useStore();

  const savedStep = me.user.onboarding_state?.step ?? 1;
  const [index, setIndex] = useState(() => Math.min(Math.max(savedStep - 1, 0), STEPS.length - 1));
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

  const [finishing, setFinishing] = useState<string | null>(null);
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
    void persist(clamped, answers);
  }

  const connected = (kind: "google_calendar" | "zoom") =>
    store.integrations[kind]?.connected || me.integrations.some((i) => i.kind === kind && i.connected);

  async function connect(kind: "google_calendar" | "zoom") {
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
                whatsapp_consent: true,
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

  async function finish(dest: string) {
    setFinishing(dest);
    setFinishError(null);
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
    try {
      await api("/onboarding", {
        method: "POST",
        json: {
          display_name: a.display_name.trim(),
          ...(a.role_key ? { role_key: a.role_key } : {}),
          ...(roleTag ? { role_tag: roleTag } : {}),
          recipients: a.recipients,
          join_mode: a.join_mode,
          ...(attribution ? { attribution } : {}),
          ...(a.company_name.trim() ? { company_name: a.company_name.trim() } : {}),
          ...(a.company_description.trim() ? { company_description: a.company_description.trim() } : {}),
        },
      });
      await store.refresh();
      router.push(dest);
    } catch {
      setFinishError(t("onboarding.capture.finishFailed"));
      setFinishing(null);
    }
  }

  const back = index > 0 ? () => go(index - 1) : undefined;
  const forward = () => go(index + 1);

  return (
    <OnboardingLayout step={index + 1} total={TOTAL_STEPS} onBack={back} art={<ArtImage src={ART[step]} priority={index === 0} />}>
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
          <Heading focusKey={step} title={t("onboarding.name.title")} sub={t("onboarding.name.sub")} />
          <input
            className="field text-center font-medium"
            value={a.display_name}
            onChange={(e) => patch({ display_name: e.target.value })}
            placeholder={t("onboarding.name.placeholder")}
            aria-label={t("onboarding.name.label")}
            maxLength={120}
            autoFocus
          />
          <Button size="lg" block type="submit" disabled={!a.display_name.trim()}>
            {t("onboarding.name.cta")}
          </Button>
        </form>
      )}

      {step === "role" && (
        <div className="space-y-5">
          <Heading focusKey={step} title={t("onboarding.role.title")} sub={t("onboarding.role.sub")} />
          <div className="flex flex-wrap justify-center gap-2" role="group" aria-label={t("onboarding.role.title")}>
            {ROLE_KEYS.map((r) => (
              <Chip key={r} selected={a.role_key === r} onClick={() => patch({ role_key: r })}>
                {t(`onboarding.role.options.${r}` as TKey)}
              </Chip>
            ))}
          </div>
          {a.role_key === "other" ? (
            <div className="space-y-1.5 animate-fade-up">
              <label htmlFor="ob-role-other" className="block text-[0.8125rem] font-medium text-[var(--ink-2)]">
                {t("onboarding.role.otherLabel")}
              </label>
              <input
                id="ob-role-other"
                className="field"
                maxLength={120}
                placeholder={t("onboarding.role.otherPlaceholder")}
                value={a.role_other}
                onChange={(e) => patch({ role_other: e.target.value })}
              />
            </div>
          ) : null}
          <p className="text-center text-[0.75rem] leading-5 text-[var(--muted)]">{t("onboarding.role.draftNote")}</p>
          <Button size="lg" block onClick={forward} disabled={!a.role_key || (a.role_key === "other" && !a.role_other.trim())}>
            {t("common.next")}
          </Button>
        </div>
      )}

      {step === "defaults" && (
        <div className="space-y-5">
          <Heading focusKey={step} title={t("onboarding.defaults.title")} sub={t("onboarding.defaults.sub")} />
          <div className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="ob-join" className="block text-[0.8125rem] font-medium text-[var(--ink-2)]">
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
              <label htmlFor="ob-recipients" className="block text-[0.8125rem] font-medium text-[var(--ink-2)]">
                {t("onboarding.defaults.recipientsLabel")}
              </label>
              <Select
                id="ob-recipients"
                value={a.recipients}
                onChange={(v) => patch({ recipients: v as Recipients })}
                options={[
                  { value: "owner_only", label: t("onboarding.defaults.onlyMe") },
                  { value: "owner_and_organiser", label: t("onboarding.defaults.meAndOrganiser") },
                  { value: "all_participants", label: t("onboarding.defaults.everyone") },
                ]}
              />
              {a.recipients === "all_participants" ? (
                <p className="text-[0.75rem] leading-5 text-[var(--color-warn)]">{t("onboarding.defaults.everyoneWarning")}</p>
              ) : null}
            </div>
          </div>
          <Button size="lg" block onClick={forward}>
            {t("common.next")}
          </Button>
        </div>
      )}

      {step === "connect" && (
        <div className="space-y-5">
          <Heading focusKey={step} title={t("onboarding.connect.title")} sub={t("onboarding.connect.sub")} />
          <div className="space-y-3">
            {(
              [
                ["google_calendar", <GCalMark key="g" size={20} />, t("onboarding.connect.googleCalendar")],
                ["zoom", <ZoomMark key="z" size={20} />, t("onboarding.connect.zoom")],
              ] as const
            ).map(([kind, icon, label]) => {
              const isConnected = connected(kind);
              return (
                <button
                  key={kind}
                  type="button"
                  disabled={isConnected || connecting !== null}
                  onClick={() => void connect(kind)}
                  className={`flex h-14 w-full items-center justify-between gap-3 rounded-xl border px-4 text-[0.9375rem] font-bold transition focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] ${
                    isConnected
                      ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)] text-[var(--accent-brand-strong)]"
                      : "border-[var(--line-strong)] bg-[var(--surface)] text-[var(--ink)] hover:border-[var(--color-brand-300)] disabled:opacity-70"
                  }`}
                >
                  <span className="inline-flex items-center gap-3">
                    {icon}
                    <bdi>{label}</bdi>
                  </span>
                  <span className="inline-flex items-center gap-1.5 text-[0.8125rem] font-medium">
                    {isConnected ? (
                      <>
                        <Check size={16} variant="Bold" className="text-[var(--color-ok)]" />
                        {t("onboarding.connect.connected")}
                      </>
                    ) : connecting === kind ? (
                      t("onboarding.connect.connecting")
                    ) : (
                      t("onboarding.connect.connect")
                    )}
                  </span>
                </button>
              );
            })}
          </div>
          <p className="text-center text-[0.75rem] leading-5 text-[var(--muted)]">{t("onboarding.connect.reads")}</p>
          {connectError ? (
            <p role="alert" className="text-center text-[0.8125rem] text-[var(--color-danger)]">
              {connectError}
            </p>
          ) : null}
          <div className="space-y-2">
            <Button size="lg" block onClick={forward}>
              {t("common.next")}
            </Button>
            {!connected("google_calendar") && !connected("zoom") ? (
              <button
                type="button"
                onClick={forward}
                className="mx-auto block text-[0.8125rem] text-[var(--muted)] hover:text-[var(--ink)]"
              >
                {t("common.later")}
              </button>
            ) : null}
          </div>
        </div>
      )}

      {step === "delivery" && (
        <form
          className="space-y-5"
          onSubmit={(e) => {
            e.preventDefault();
            void saveDelivery();
          }}
        >
          <Heading focusKey={step} title={t("onboarding.delivery.title")} sub={t("onboarding.delivery.sub")} />
          <div className="space-y-3" role="group" aria-label={t("onboarding.delivery.title")}>
            <RadioCard
              icon={<Mail size={19} className="text-[var(--accent-brand)]" />}
              title={t("onboarding.delivery.email")}
              description={t("onboarding.delivery.emailDesc")}
              selected={a.deliver_email}
              onClick={() => patch({ deliver_email: !a.deliver_email })}
            />
            <RadioCard
              icon={<WhatsAppMark size={20} />}
              title={t("onboarding.delivery.whatsapp")}
              description={t("onboarding.delivery.whatsappDesc")}
              selected={a.deliver_whatsapp}
              onClick={() => patch({ deliver_whatsapp: !a.deliver_whatsapp })}
              tone="green"
            />
          </div>
          {a.deliver_whatsapp ? (
            <div className="space-y-3 animate-fade-up">
              <div className="space-y-1.5">
                <label htmlFor="ob-phone" className="block text-[0.8125rem] font-medium text-[var(--ink-2)]">
                  {t("onboarding.delivery.phoneLabel")}
                </label>
                <input
                  id="ob-phone"
                  className="field field-outline"
                  placeholder={me.preferences?.phone_set ? "•••••••••" : t("onboarding.delivery.phonePlaceholder")}
                  inputMode="tel"
                  autoComplete="tel"
                  dir="ltr"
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
              </div>
              <label className="flex cursor-pointer items-start gap-2 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
                <input
                  type="checkbox"
                  checked={consent}
                  onChange={(e) => {
                    setConsent(e.target.checked);
                    setConsentError(null);
                  }}
                  aria-describedby="ob-consent-error"
                  className="mt-0.5 size-4 shrink-0 accent-[var(--color-brand-600)]"
                />
                <span>{t("onboarding.delivery.consent")}</span>
              </label>
              <p id="ob-consent-error" role="alert" className="text-[0.75rem] text-[var(--color-danger)] empty:hidden">
                {consentError ?? ""}
              </p>
            </div>
          ) : null}
          {!a.deliver_email && !a.deliver_whatsapp ? (
            <p className="text-center text-[0.75rem] text-[var(--muted)]">{t("onboarding.delivery.noneSelected")}</p>
          ) : null}
          {deliveryError ? (
            <p role="alert" className="text-center text-[0.8125rem] text-[var(--color-danger)]">
              {deliveryError}
            </p>
          ) : null}
          <Button size="lg" block type="submit" disabled={savingDelivery}>
            {savingDelivery ? t("onboarding.delivery.saving") : t("common.next")}
          </Button>
        </form>
      )}

      {step === "about" && (
        <div className="space-y-5">
          <Heading focusKey={step} title={t("onboarding.about.title")} sub={t("onboarding.about.sub")} />
          <div className="space-y-1.5">
            <label htmlFor="ob-company" className="block text-[0.8125rem] font-medium text-[var(--ink-2)]">
              {t("onboarding.about.companyName")} <span className="text-[var(--muted)]">{t("common.optional")}</span>
            </label>
            <input
              id="ob-company"
              className="field"
              maxLength={200}
              placeholder={t("onboarding.about.companyPlaceholder")}
              value={a.company_name}
              onChange={(e) => patch({ company_name: e.target.value })}
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="ob-about" className="block text-[0.8125rem] font-medium text-[var(--ink-2)]">
              {t("onboarding.about.description")} <span className="text-[var(--muted)]">{t("common.optional")}</span>
            </label>
            <textarea
              id="ob-about"
              className="field min-h-[4.5rem]"
              maxLength={2000}
              placeholder={t("onboarding.about.descriptionPlaceholder")}
              value={a.company_description}
              onChange={(e) => patch({ company_description: e.target.value })}
            />
            <p className="text-[0.75rem] text-[var(--muted)]">{t("onboarding.about.draftNote")}</p>
          </div>
          <fieldset className="space-y-2">
            <legend className="mb-1.5 block text-[0.8125rem] font-medium text-[var(--ink-2)]">
              {t("onboarding.about.source")} <span className="text-[var(--muted)]">{t("common.optional")}</span>
            </legend>
            <div className="flex flex-wrap gap-2">
              {SOURCE_KEYS.map((s) => (
                <Chip
                  key={s}
                  selected={a.attribution === s}
                  onClick={() => patch({ attribution: a.attribution === s ? "" : s })}
                >
                  {t(`onboarding.about.sources.${s}` as TKey)}
                </Chip>
              ))}
            </div>
            {a.attribution === "other" ? (
              <input
                className="field animate-fade-up"
                aria-label={t("onboarding.about.sourceOther")}
                placeholder={t("onboarding.about.sourceOther")}
                maxLength={100}
                value={a.attribution_other}
                onChange={(e) => patch({ attribution_other: e.target.value })}
              />
            ) : null}
          </fieldset>
          <Button size="lg" block onClick={forward}>
            {t("common.next")}
          </Button>
        </div>
      )}

      {step === "capture" && (
        <div className="space-y-5">
          <Heading focusKey={step} title={t("onboarding.capture.title")} sub={t("onboarding.capture.sub")} />
          {!verified ? (
            <div className="space-y-2">
              <p className="text-center text-[0.8125rem] text-[var(--ink-2)]">{t("onboarding.capture.unverified")}</p>
              <VerifyEmailBanner email={me.user.email} onVerified={() => setVerified(true)} />
            </div>
          ) : null}
          <div className="space-y-3">
            {(
              [
                ["/record", <Mic key="r" size={20} className="text-[var(--accent-brand)]" />, "record", "recordDesc"],
                ["/dashboard?open=join", <Link2 key="j" size={20} className="text-[var(--color-amber-cta)]" />, "join", "joinDesc"],
                ["/upload", <CloudUpload key="u" size={20} className="text-[var(--color-ok)]" />, "upload", "uploadDesc"],
              ] as const
            ).map(([dest, icon, title, desc]) => (
              <button
                key={dest}
                type="button"
                disabled={finishing !== null}
                onClick={() => void finish(dest)}
                className="flex w-full items-center gap-3 rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-4 text-start transition hover:border-[var(--color-brand-300)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] disabled:opacity-60"
              >
                <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-[var(--sunken)]">{icon}</span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[0.9375rem] font-bold text-[var(--ink)]">
                    {t(`onboarding.capture.${title}` as TKey)}
                  </span>
                  <span className="block text-[0.8125rem] text-[var(--muted)]">{t(`onboarding.capture.${desc}` as TKey)}</span>
                </span>
                {finishing === dest ? (
                  <span className="text-[0.75rem] text-[var(--muted)]">{t("onboarding.capture.finishing")}</span>
                ) : null}
              </button>
            ))}
          </div>
          {finishError ? (
            <p role="alert" className="text-center text-[0.8125rem] text-[var(--color-danger)]">
              {finishError}
            </p>
          ) : null}
          <p className="text-center text-[0.75rem] leading-5 text-[var(--muted)]">{t("onboarding.capture.freeNote")}</p>
          <button
            type="button"
            disabled={finishing !== null}
            onClick={() => void finish(next ?? "/dashboard")}
            className="mx-auto block text-[0.8125rem] text-[var(--muted)] hover:text-[var(--ink)] disabled:opacity-60"
          >
            {finishing === (next ?? "/dashboard") ? t("onboarding.capture.finishing") : t("onboarding.capture.later")}
          </button>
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

  // An account that has finished onboarding does not do it again, however it
  // arrived here — a stale link, the back button, a new device (where /me has
  // now set the cookie middleware looks for).
  useEffect(() => {
    if (ready && onboardingDone) router.replace(next ?? "/dashboard");
    if (ready && !signedIn) router.replace("/login?next=/onboarding");
  }, [ready, signedIn, onboardingDone, next, router]);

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
  return <OnboardingFlow me={me} next={next} />;
}

export default function OnboardingPage() {
  return (
    <Suspense fallback={<OnboardingRouteLoading />}>
      <OnboardingGate />
    </Suspense>
  );
}

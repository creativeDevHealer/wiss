"use client";

import { useCallback, useEffect, useId, useState, type ReactNode } from "react";
import { ChevronDown, Mail, TriangleAlert } from "@/components/icons";
import { Modal } from "@/components/ui/Modal";
import { Spinner } from "@/components/ui/Spinner";
import { WhatsAppMark } from "@/components/icons/brands";
import { recipientModeKey, type RecipientMode } from "@/components/delivery/RecipientsPanel";
import { WhatsAppOptIn } from "@/components/delivery/WhatsAppOptIn";
import { brand } from "@/lib/brand";
import { formatPhone, isIsraeliMobile, toE164 } from "@/lib/phone";
import { useT, type Translator } from "@/lib/i18n/client";
import { api, ApiError, useStore } from "@/lib/store";
import { Footer, WA_NUMBER } from "./shared";

/** GET /delivery/settings */
export interface DeliverySettings {
  summary_style?: import("@/lib/whatsapp-summary-style").WhatsappSummaryStyle;
  recipients: {
    user_default: RecipientMode | null;
    workspace_default: RecipientMode;
    effective: RecipientMode;
    source: "user" | "workspace" | "session";
    can_edit_workspace: boolean;
  };
  channels: { email: boolean; whatsapp: boolean; phone_masked: string | null; consented_at: string | null };
  plan: { code: string; delivery: boolean };
  capabilities: { email: boolean; whatsapp: boolean; summary_styles?: boolean };
  confirmation: { confirmed_at: string | null };
}

/** Reads the delivery settings each time `active` turns on. */
export function useDeliverySettings(active: boolean) {
  const [data, setData] = useState<DeliverySettings | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      setData(await api<DeliverySettings>("/delivery/settings"));
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (active) void reload();
  }, [active, reload]);

  return { data, setData, loading, error, reload };
}

function whatsappUnavailable(s: DeliverySettings | null, t: Translator): string | undefined {
  if (!s) return undefined;
  if (!s.capabilities.whatsapp) return t("cap.whatsapp.errors.notConfigured");
  if (!s.plan.delivery) return t("cap.deliveryModal.waPlan");
  return undefined;
}

/**
 * WhatsApp opt-in, as the reference dialog (18): the sentence, the number
 * field, the consent checkbox, and the dialog's own "שמירה והפעלה" button.
 * FR-DLV-021, FR-INT-021.
 *
 * The number is normalised with lib/phone.ts as it is typed — the function the
 * server uses. The consent wording is cap.whatsapp.consent — the reference
 * dialog's sentence. The server stores each consent against that wording's
 * version (WHATSAPP_CONSENT_VERSION, whatsapp_optin.he.v2, in api/delivery.ts)
 * as evidence, so re-wording it means a new version there, never an edit here.
 */
export function ConnectWhatsAppModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT();
  const { delivery, set, refresh } = useStore();
  const settings = useDeliverySettings(open);
  const reason = whatsappUnavailable(settings.data, t);
  const id = useId();
  const [phone, setPhone] = useState("");
  const [touched, setTouched] = useState(false);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Always mounted (ModalHost): every opening starts with an empty, unticked form.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setPhone("");
      setTouched(false);
      setConsent(false);
      setError(null);
    }
  }

  const e164 = toE164(phone);
  const invalid = touched && phone.trim() !== "" && !e164;
  const landline = !!e164 && e164.startsWith("+972") && !isIsraeliMobile(e164);
  const formReady = !!settings.data && !settings.error && !reason;

  async function submit() {
    setTouched(true);
    if (!e164 || !consent || !formReady) return;
    setBusy(true);
    setError(null);
    try {
      await api<{ phone_masked: string; consented_at: string }>("/delivery/whatsapp", {
        method: "POST",
        json: { phone: e164, consent: true, surface: "whatsapp_modal" },
      });
      set("delivery", { ...delivery, whatsapp: true, phone: "" });
      void refresh();
      onClose();
    } catch (err) {
      const code = err instanceof ApiError ? (typeof err.meta.code === "string" ? err.meta.code : err.code) : "network";
      setError(
        code === "not_configured"
          ? t("cap.whatsapp.errors.notConfigured")
          : code === "plan_required"
            ? t("cap.whatsapp.errors.plan")
            : code === "phone_invalid"
              ? t("cap.whatsapp.errors.invalid")
              : t("cap.whatsapp.errors.failed"),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t("cap.deliveryModal.waTitle")}
      footer={
        <Footer
          primary={busy ? t("cap.common.busySaving") : t("cap.deliveryModal.waSave")}
          disabled={!formReady || busy || !e164 || !consent}
          onCancel={onClose}
          onPrimary={() => void submit()}
        />
      }
    >
      <p className="text-[0.9375rem] leading-7 text-[var(--ink-2)]">
        {t.rich("cap.deliveryModal.waBody", {
          whatsapp: <bdi>WhatsApp</bdi>,
          brand: <bdi>{brand.name}</bdi>,
          number: (
            <bdi dir="ltr" className="font-mono text-[0.8125rem]">
              {WA_NUMBER}
            </bdi>
          ),
        })}
      </p>

      {settings.loading && !settings.data ? (
        <p role="status" className="mt-4 flex items-center gap-2 text-[0.8125rem] text-[var(--muted)]">
          <Spinner size={14} /> {t("cap.deliveryModal.checking")}
        </p>
      ) : settings.error ? (
        <p role="alert" className="mt-4 text-[0.8125rem] text-[var(--color-danger)]">
          {t("cap.deliveryModal.loadFailed")}{" "}
          <button type="button" className="underline" onClick={() => void settings.reload()}>
            {t("common.retry")}
          </button>
        </p>
      ) : reason ? (
        <p className="mt-4 rounded-xl bg-[var(--sunken)] p-3 text-[0.8125rem] leading-5 text-[var(--ink-2)]">{reason}</p>
      ) : (
        <>
          {settings.data?.channels.whatsapp && settings.data.channels.phone_masked ? (
            <p className="mt-3 text-[0.75rem] text-[var(--muted)]">
              {t.rich("cap.deliveryModal.alreadyConnected", {
                whatsapp: <bdi>WhatsApp</bdi>,
                phone: <bdi dir="ltr">{settings.data.channels.phone_masked}</bdi>,
              })}
            </p>
          ) : null}

          <div className="mt-4 space-y-1.5">
            <label htmlFor={`${id}-phone`} className="block text-[0.8125rem] font-medium text-[var(--ink-2)]">
              {t.rich("cap.deliveryModal.phoneLabel", { whatsapp: <bdi>WhatsApp</bdi> })}
            </label>
            <input
              id={`${id}-phone`}
              className={`field ${t.locale === "he" ? "text-end" : ""}`}
              inputMode="tel"
              autoComplete="tel"
              dir="ltr"
              placeholder="0501234567"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              onBlur={() => setTouched(true)}
              aria-invalid={invalid || undefined}
              aria-describedby={`${id}-hint`}
            />
            {/* Silent until something is typed, as in the reference. */}
            <p id={`${id}-hint`} aria-live="polite" className="text-[0.75rem] leading-5">
              {invalid ? (
                <span className="text-[var(--color-danger)]">
                  {t.rich("cap.whatsapp.invalidHint", { a: <bdi>050-1234567</bdi>, b: <bdi>+972501234567</bdi> })}
                </span>
              ) : e164 ? (
                <span className="text-[var(--muted)]">
                  {t.rich("cap.whatsapp.savedAs", { e164: <bdi dir="ltr">{e164}</bdi>, pretty: <bdi>{formatPhone(e164)}</bdi> })}
                  {landline ? t("cap.whatsapp.landline") : ""}
                </span>
              ) : null}
            </p>
          </div>

          {/* FR-INT-021: this checkbox event, its time and the number are the opt-in record. */}
          <label className="mt-3 flex items-start gap-2.5 text-[0.75rem] leading-5 text-[var(--ink-2)]">
            <input
              type="checkbox"
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
              className="mt-0.5 size-4 shrink-0 accent-[var(--color-brand-600)]"
            />
            <span>
              {t.rich("cap.whatsapp.consent", {
                whatsapp: <bdi>WhatsApp</bdi>,
                brand: <bdi>{brand.name}</bdi>,
                number: <bdi>{WA_NUMBER}</bdi>,
                stop: <strong>STOP</strong>,
              })}
            </span>
          </label>

          {error ? (
            <p role="alert" className="mt-3 text-[0.8125rem] text-[var(--color-danger)]">
              {error}
            </p>
          ) : null}
        </>
      )}
    </Modal>
  );
}

/* ---------------------------------------------------------------- */

/**
 * Where summaries go and who else gets them. FR-DLV-001, FR-DLV-003.
 *
 * As the reference dialog (20): two checkbox cards and the recipients select.
 * WhatsApp is still switched on only through the opt-in form (number and
 * explicit consent) — ticking its card opens that form under it — and
 * un-ticking a connected WhatsApp disconnects it when the dialog is saved.
 * The recipients default is the user's own and may be left to the workspace
 * default ("default"); a single meeting can still override it on its page.
 */
export function SummaryPrefsModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT();
  const { delivery, meetingSettings, set } = useStore();
  const settings = useDeliverySettings(open);
  const perMeetingId = useId();
  const [email, setEmail] = useState(delivery.email);
  const [whatsapp, setWhatsapp] = useState(delivery.whatsapp);
  const [recipients, setRecipients] = useState<string>("default");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!settings.data) return;
    setEmail(settings.data.channels.email);
    setWhatsapp(settings.data.channels.whatsapp);
    setRecipients(settings.data.recipients.user_default ?? "default");
    setError(null);
  }, [settings.data]);

  const s = settings.data;
  const connected = !!s?.channels.whatsapp;
  const waReason = whatsappUnavailable(s, t);
  const effective: RecipientMode | undefined = recipients === "default" ? s?.recipients.workspace_default : (recipients as RecipientMode);
  const willMailEveryone = effective === "all_participants";

  async function save() {
    if (!s) return;
    if (whatsapp && !connected) {
      setError(t("cap.deliveryModal.waFinish", { whatsapp: "WhatsApp" }));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      let nextDelivery = delivery;
      if (email !== s.channels.email) {
        await api("/preferences", { method: "PATCH", json: { deliver_email: email } });
        nextDelivery = { ...nextDelivery, email };
        set("delivery", nextDelivery);
      }
      if (!whatsapp && connected) {
        try {
          await api("/delivery/whatsapp", { method: "DELETE" });
        } catch {
          setError(t("cap.deliveryModal.disconnectFailed"));
          return;
        }
        nextDelivery = { ...nextDelivery, whatsapp: false, phone: "" };
        set("delivery", nextDelivery);
      }
      if (recipients !== (s.recipients.user_default ?? "default")) {
        const next = await api<DeliverySettings>("/delivery/settings", {
          method: "PUT",
          json: { recipients: recipients === "default" ? null : recipients },
        });
        set("meetingSettings", { ...meetingSettings, recipients: next.recipients.effective });
      }
      onClose();
    } catch (err) {
      setError(
        err instanceof ApiError && err.code === "validation_failed" ? t("cap.deliveryModal.invalidValue") : t("cap.common.saveFailed"),
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t("cap.deliveryModal.prefsTitle")}
      footer={
        <Footer
          primary={saving ? t("cap.common.busySaving") : t("common.save")}
          disabled={saving || !s}
          onCancel={onClose}
          onPrimary={() => void save()}
        />
      }
    >
      <p className="text-[0.9375rem] leading-7 text-[var(--ink-2)]">{t("cap.deliveryModal.intro")}</p>

      {settings.loading && !s ? (
        <p role="status" className="mt-4 flex items-center gap-2 text-[0.8125rem] text-[var(--muted)]">
          <Spinner size={14} /> {t("cap.common.loading")}
        </p>
      ) : settings.error || !s ? (
        <p role="alert" className="mt-4 text-[0.8125rem] text-[var(--color-danger)]">
          {t("cap.deliveryModal.loadPrefsFailed")}{" "}
          <button type="button" className="underline" onClick={() => void settings.reload()}>
            {t("common.retry")}
          </button>
        </p>
      ) : (
        <>
          {!s.plan.delivery ? (
            <p className="mt-4 rounded-xl bg-[var(--sunken)] p-3 text-[0.75rem] leading-5 text-[var(--ink-2)]">
              {t.rich("cap.deliveryModal.notInPlan", { whatsapp: <bdi>WhatsApp</bdi> })}
            </p>
          ) : null}

          <h3 className="mb-2 mt-5 text-[0.8125rem] font-medium text-[var(--ink-2)]">{t("cap.deliveryModal.howHeading")}</h3>
          <div className="space-y-2">
            <ChannelRow
              icon={<Mail size={18} />}
              title={t("cap.deliveryModal.email")}
              description={s.capabilities.email ? t("cap.deliveryModal.emailDesc") : t("cap.deliveryModal.emailNotConfigured")}
              checked={email}
              onChange={setEmail}
            />
            <ChannelRow
              icon={<WhatsAppMark size={18} />}
              tone="green"
              title={t("cap.deliveryModal.whatsapp")}
              description={
                connected && s.channels.phone_masked
                  ? t.rich("cap.deliveryModal.connectedTo", { phone: <bdi dir="ltr">{s.channels.phone_masked}</bdi> })
                  : t("cap.deliveryModal.waDesc")
              }
              checked={whatsapp}
              onChange={(v) => {
                setWhatsapp(v);
                setError(null);
              }}
            />
            {whatsapp && !connected ? (
              <div className="rounded-xl border border-[var(--line)] p-3 animate-fade-up">
                <WhatsAppOptIn
                  surface="summary_prefs"
                  available={!waReason}
                  unavailableReason={waReason}
                  onDone={() => {
                    set("delivery", { ...delivery, whatsapp: true, phone: "" });
                    void settings.reload();
                  }}
                  onCancel={() => setWhatsapp(false)}
                />
              </div>
            ) : null}
          </div>

          <h3 className="mb-2 mt-5 text-[0.8125rem] font-medium text-[var(--ink-2)]">{t("cap.deliveryModal.whoHeading")}</h3>
          <div className="relative">
            <select
              aria-label={t("cap.deliveryModal.recipientsAria")}
              aria-describedby={perMeetingId}
              value={recipients}
              onChange={(e) => setRecipients(e.target.value)}
              className="field appearance-none pe-10 font-bold"
            >
              <option value="default">
                {t("cap.deliveryModal.workspaceDefault", { mode: t(recipientModeKey(s.recipients.workspace_default)) })}
              </option>
              <option value="owner_only">{t("onboarding.defaults.onlyMe")}</option>
              <option value="owner_and_organiser">{t("onboarding.defaults.meAndOrganiser")}</option>
              <option value="all_participants">{t("onboarding.defaults.everyone")}</option>
            </select>
            <ChevronDown size={17} className="pointer-events-none absolute inset-y-0 end-3 my-auto text-[var(--ink-2)]" />
          </div>
          <p id={perMeetingId} className="sr-only">
            {t("cap.deliveryModal.perMeeting")}
          </p>

          {/* FR-DLV-003: the addresses are named, and confirmed, before the first send to everyone. */}
          {willMailEveryone && !s.confirmation.confirmed_at ? (
            <div className="mt-3 flex gap-2.5 rounded-xl bg-[var(--color-warn-soft)] p-3.5 animate-fade-up">
              <TriangleAlert size={17} className="mt-0.5 shrink-0 text-[var(--color-warn)]" />
              <p className="text-[0.8125rem] leading-5 text-[var(--color-warn)]">{t("cap.deliveryModal.everyoneWarning")}</p>
            </div>
          ) : null}

          {error ? (
            <p role="alert" className="mt-3 text-[0.8125rem] text-[var(--color-danger)]">
              {error}
            </p>
          ) : null}
        </>
      )}
    </Modal>
  );
}

/** The reference's channel card: an icon tile, the name and a line under it, and a checkbox on the end side. */
function ChannelRow({
  icon,
  title,
  description,
  checked,
  onChange,
  tone = "brand",
}: {
  icon: ReactNode;
  title: string;
  description: ReactNode;
  checked: boolean;
  onChange: (v: boolean) => void;
  tone?: "brand" | "green";
}) {
  return (
    <label
      className={`flex cursor-pointer items-center gap-3 rounded-xl border p-3 transition ${
        checked ? "border-[var(--color-brand-300)] bg-[var(--tint-brand)]" : "border-[var(--line)] bg-[var(--surface)]"
      }`}
    >
      <span
        className={`grid size-9 shrink-0 place-items-center rounded-lg ${
          tone === "green" ? "bg-[var(--color-ok-soft)]" : "bg-[var(--surface)] text-[var(--accent-brand)] ring-1 ring-[var(--tint-brand-strong)]"
        }`}
      >
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[0.875rem] font-bold text-[var(--ink)]">{title}</span>
        <span className="block text-[0.75rem] text-[var(--muted)]">{description}</span>
      </span>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="size-4 shrink-0 accent-[var(--color-brand-600)]"
      />
    </label>
  );
}

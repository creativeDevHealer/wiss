"use client";

import { useCallback, useEffect, useState } from "react";
import { ChevronDown, Mail, TriangleAlert } from "@/components/icons";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Spinner } from "@/components/ui/Spinner";
import { WhatsAppMark } from "@/components/icons/brands";
import { recipientModeKey, type RecipientMode } from "@/components/delivery/RecipientsPanel";
import { WhatsAppOptIn } from "@/components/delivery/WhatsAppOptIn";
import { brand } from "@/lib/brand";
import { useT, type Translator } from "@/lib/i18n/client";
import { api, ApiError, useStore } from "@/lib/store";
import { Footer, WA_NUMBER } from "./shared";

/** GET /delivery/settings */
export interface DeliverySettings {
  recipients: {
    user_default: RecipientMode | null;
    workspace_default: RecipientMode;
    effective: RecipientMode;
    source: "user" | "workspace" | "session";
    can_edit_workspace: boolean;
  };
  channels: { email: boolean; whatsapp: boolean; phone_masked: string | null; consented_at: string | null };
  plan: { code: string; delivery: boolean };
  capabilities: { email: boolean; whatsapp: boolean };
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

export function ConnectWhatsAppModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT();
  const { delivery, set } = useStore();
  const settings = useDeliverySettings(open);
  const reason = whatsappUnavailable(settings.data, t);

  return (
    <Modal open={open} onClose={onClose} title={t("cap.deliveryModal.waTitle")}>
      <p className="text-[0.9rem] leading-6 text-[var(--ink-2)]">
        {t.rich("cap.deliveryModal.waBody", {
          whatsapp: <bdi>WhatsApp</bdi>,
          brand: <bdi>{brand.name}</bdi>,
          number: <bdi>{WA_NUMBER}</bdi>,
        })}
      </p>
      <div className="mt-4">
        {settings.loading && !settings.data ? (
          <p role="status" className="flex items-center gap-2 text-[0.8125rem] text-[var(--muted)]">
            <Spinner size={14} /> {t("cap.deliveryModal.checking")}
          </p>
        ) : settings.error ? (
          <p role="alert" className="text-[0.8125rem] text-[var(--color-danger)]">
            {t("cap.deliveryModal.loadFailed")}{" "}
            <button type="button" className="underline" onClick={() => void settings.reload()}>
              {t("common.retry")}
            </button>
          </p>
        ) : (
          <>
            {settings.data?.channels.whatsapp && settings.data.channels.phone_masked ? (
              <p className="mb-3 text-[0.8125rem] text-[var(--ink-2)]">
                {t.rich("cap.deliveryModal.alreadyConnected", {
                  whatsapp: <bdi>WhatsApp</bdi>,
                  phone: <bdi dir="ltr">{settings.data.channels.phone_masked}</bdi>,
                })}
              </p>
            ) : null}
            <WhatsAppOptIn
              surface="whatsapp_modal"
              available={!reason}
              unavailableReason={reason}
              onDone={() => {
                set("delivery", { ...delivery, whatsapp: true, phone: "" });
                onClose();
              }}
              onCancel={onClose}
            />
          </>
        )}
      </div>
    </Modal>
  );
}

/* ---------------------------------------------------------------- */

/**
 * Where summaries go and who else gets them. FR-DLV-001, FR-DLV-003.
 *
 * The recipients default is the user's own and may be left to the workspace
 * default ("default"); a single meeting can still override it on its own page.
 * WhatsApp is switched on through the opt-in form, never by sending a masked
 * placeholder as a phone number, which is what this modal used to do.
 */
export function SummaryPrefsModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT();
  const { delivery, meetingSettings, set } = useStore();
  const settings = useDeliverySettings(open);
  const [email, setEmail] = useState(delivery.email);
  const [recipients, setRecipients] = useState<string>("default");
  const [waForm, setWaForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!settings.data) return;
    setEmail(settings.data.channels.email);
    setRecipients(settings.data.recipients.user_default ?? "default");
    setWaForm(false);
    setError(null);
  }, [settings.data]);

  const s = settings.data;
  const effective: RecipientMode | undefined = recipients === "default" ? s?.recipients.workspace_default : (recipients as RecipientMode);
  const willMailEveryone = effective === "all_participants";

  async function disconnectWhatsapp() {
    setError(null);
    try {
      await api("/delivery/whatsapp", { method: "DELETE" });
      set("delivery", { ...delivery, whatsapp: false, phone: "" });
      await settings.reload();
    } catch {
      setError(t("cap.deliveryModal.disconnectFailed"));
    }
  }

  async function save() {
    if (!s) return;
    setSaving(true);
    setError(null);
    try {
      if (email !== s.channels.email) {
        await api("/preferences", { method: "PATCH", json: { deliver_email: email } });
        set("delivery", { ...delivery, email });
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
      <p className="text-[0.9rem] leading-6 text-[var(--ink-2)]">{t("cap.deliveryModal.intro")}</p>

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
            <p className="mt-4 rounded-xl bg-[var(--sunken)] p-3 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
              {t.rich("cap.deliveryModal.notInPlan", { whatsapp: <bdi>WhatsApp</bdi> })}
            </p>
          ) : null}

          <h3 className="mb-2 mt-5 text-[0.8125rem] font-medium text-[var(--ink-2)]">{t("cap.deliveryModal.howHeading")}</h3>
          <div className="space-y-2">
            <ChannelRow
              icon={<Mail size={18} className="text-[var(--accent-brand)]" />}
              title={t("cap.deliveryModal.email")}
              description={s.capabilities.email ? t("cap.deliveryModal.emailDesc") : t("cap.deliveryModal.emailNotConfigured")}
              checked={email}
              onChange={setEmail}
            />
            <div className="rounded-xl border border-[var(--line)] p-3">
              <div className="flex items-center gap-3">
                <span className="shrink-0">
                  <WhatsAppMark size={19} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[0.875rem] font-bold text-[var(--ink)]">{t("cap.deliveryModal.whatsapp")}</span>
                  <span className="block text-[0.75rem] text-[var(--muted)]">
                    {s.channels.whatsapp && s.channels.phone_masked
                      ? t.rich("cap.deliveryModal.connectedTo", { phone: <bdi dir="ltr">{s.channels.phone_masked}</bdi> })
                      : t("cap.deliveryModal.waDesc")}
                  </span>
                </span>
                {s.channels.whatsapp ? (
                  <Button size="sm" variant="secondary" onClick={() => void disconnectWhatsapp()}>
                    {t("cap.common.disconnect")}
                  </Button>
                ) : !waForm ? (
                  <Button size="sm" variant="secondary" onClick={() => setWaForm(true)}>
                    {t("cap.common.connect")}
                  </Button>
                ) : null}
              </div>
              {!s.channels.whatsapp && waForm ? (
                <div className="mt-3 border-t border-[var(--line)] pt-3">
                  <WhatsAppOptIn
                    surface="summary_prefs"
                    available={!whatsappUnavailable(s, t)}
                    unavailableReason={whatsappUnavailable(s, t)}
                    onDone={() => {
                      set("delivery", { ...delivery, whatsapp: true, phone: "" });
                      setWaForm(false);
                      void settings.reload();
                    }}
                    onCancel={() => setWaForm(false)}
                  />
                </div>
              ) : null}
            </div>
          </div>

          <h3 className="mb-2 mt-5 text-[0.8125rem] font-medium text-[var(--ink-2)]">{t("cap.deliveryModal.whoHeading")}</h3>
          <div className="relative">
            <select
              aria-label={t("cap.deliveryModal.recipientsAria")}
              value={recipients}
              onChange={(e) => setRecipients(e.target.value)}
              className="field field-outline appearance-none pe-10 font-medium"
            >
              <option value="default">
                {t("cap.deliveryModal.workspaceDefault", { mode: t(recipientModeKey(s.recipients.workspace_default)) })}
              </option>
              <option value="owner_only">{t("onboarding.defaults.onlyMe")}</option>
              <option value="owner_and_organiser">{t("onboarding.defaults.meAndOrganiser")}</option>
              <option value="all_participants">{t("onboarding.defaults.everyone")}</option>
            </select>
            <ChevronDown size={17} className="pointer-events-none absolute inset-y-0 end-3 my-auto text-[var(--faint)]" />
          </div>
          <p className="mt-1.5 text-[0.75rem] text-[var(--muted)]">{t("cap.deliveryModal.perMeeting")}</p>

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

function ChannelRow({
  icon,
  title,
  description,
  checked,
  onChange,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label
      className={`flex cursor-pointer items-center gap-3 rounded-xl border p-3 transition ${
        checked ? "border-[var(--color-brand-300)] bg-[var(--tint-brand)]" : "border-[var(--line)] bg-[var(--surface)]"
      }`}
    >
      <span className="shrink-0">{icon}</span>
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

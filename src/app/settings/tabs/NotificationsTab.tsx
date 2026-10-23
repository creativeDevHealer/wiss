"use client";

import { WHATSAPP_SUMMARY_STYLES, SUMMARY_STYLE_COPY, whatsappSummaryStyle, type WhatsappSummaryStyle } from "@/lib/whatsapp-summary-style";
import { useCallback, useEffect, useState } from "react";
import { Bell, ChevronDown, Mail, Send, Shield, Trash2 } from "@/components/icons";
import { WhatsAppMark } from "@/components/icons/brands";
import { Button } from "@/components/ui/Button";
import { Toggle } from "@/components/ui/primitives";
import { Spinner } from "@/components/ui/Spinner";
import { PillButton, SettingsCard, SettingsRow, StatusLine } from "@/components/settings/ui";
import {
  NOTIFICATION_EVENTS,
  channelEnabled,
  eventDescriptionKey,
  eventLabelKey,
  type NotificationChannel,
  type NotificationEvent,
  type NotificationPrefsJson,
} from "@/components/delivery/events";
import { recipientModeKey, type RecipientMode } from "@/components/delivery/RecipientsPanel";
import { WhatsAppOptIn } from "@/components/delivery/WhatsAppOptIn";
import { useDeliverySettings, type DeliverySettings } from "@/components/modals/delivery";
import { formatDate, formatDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { api, ApiError, useStore } from "@/lib/store";

/**
 * Settings → notifications. FR-NOT-003, FR-NOT-004, FR-DLV-001, FR-DLV-004.
 *
 * Three things, each saved as it changes:
 *   - the full matrix of notification events × email / in-app, which the
 *     server's notify() reads — drawn as the reference's two cards (34, 35):
 *     "התראות מייל" and "התראות באפליקציה" with the reference's rows first,
 *     and every other event behind a "more" disclosure at the foot of each;
 *   - summary delivery: channels, the user's recipients default and the
 *     workspace default, and the precedence between them;
 *   - the workspace suppression list.
 */

type Status = { tone: "ok" | "error" | "busy"; text: string } | null;

export function NotificationsTab() {
  const settings = useDeliverySettings(true);
  return (
    <>
      <NotificationCards emailAvailable={settings.data?.capabilities.email ?? true} />
      <DeliverySection settings={settings} />
      <SuppressionSection />
    </>
  );
}

// ---------------------------------------------------------------------------
// The notification matrix. FR-NOT-003 (every C8 event × email / in-app) and
// FR-NOT-004 (reminders: C9 reminders_enabled / reminder_minutes).
// ---------------------------------------------------------------------------
const REMINDER_MINUTES = [5, 10, 15, 30, 60];

/** The reference's rows, in its order; the rest of the events follow under "more". */
const EMAIL_ROWS = ["transcript_ready", "summary_ready", "meeting_reminder"] as const;
const IN_APP_ROWS = ["summary_ready", "bot_joined", "bot_failed", "shared_with_you", "new_tasks", "billing"] as const;

interface MePrefs {
  preferences: (Record<string, unknown> & { notification_prefs?: NotificationPrefsJson | null }) | null;
}

function eventByKey(key: string): NotificationEvent | undefined {
  return NOTIFICATION_EVENTS.find((e) => e.key === key);
}

function NotificationCards({ emailAvailable }: { emailAvailable: boolean }) {
  const t = useT();
  const { notifications, set } = useStore();
  const [prefs, setPrefs] = useState<NotificationPrefsJson>({ email: notifications.email, inApp: notifications.inApp });
  const [reminders, setReminders] = useState<{ enabled: boolean; minutes: number }>({ enabled: false, minutes: 10 });
  const [loaded, setLoaded] = useState(false);
  const [status, setStatus] = useState<(Status & { channel?: NotificationChannel }) | null>(null);

  const load = useCallback(async () => {
    try {
      const me = await api<MePrefs>("/me");
      const p = me.preferences ?? {};
      if (p.notification_prefs) setPrefs({ email: p.notification_prefs.email ?? {}, inApp: p.notification_prefs.inApp ?? {} });
      setReminders({
        enabled: typeof p.reminders_enabled === "boolean" ? p.reminders_enabled : !!p.notification_prefs?.email?.meeting_reminder,
        minutes: typeof p.reminder_minutes === "number" ? p.reminder_minutes : 10,
      });
    } catch {
      /* the store's copy stands in */
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function save(
    next: NotificationPrefsJson,
    nextReminders: { enabled: boolean; minutes: number },
    channel: NotificationChannel,
  ) {
    const before = { prefs, reminders };
    setPrefs(next);
    setReminders(nextReminders);
    setStatus({ tone: "busy", text: t("common.saving"), channel });
    try {
      await api("/preferences", {
        method: "PATCH",
        json: {
          notification_prefs: next,
          reminders_enabled: nextReminders.enabled,
          reminder_minutes: nextReminders.minutes,
        },
      });
      set("notifications", { email: next.email ?? {}, inApp: next.inApp ?? {} });
      setStatus({ tone: "ok", text: t("common.saved"), channel });
    } catch {
      setPrefs(before.prefs);
      setReminders(before.reminders);
      setStatus({ tone: "error", text: t("cap.common.saveFailed"), channel });
    }
  }

  function isOn(event: NotificationEvent, channel: NotificationChannel): boolean {
    const on = channelEnabled(prefs, event, channel);
    return event.key === "meeting_reminder" ? reminders.enabled && on : on;
  }

  function toggle(event: NotificationEvent, channel: NotificationChannel) {
    const value = !isOn(event, channel);
    const next: NotificationPrefsJson = {
      email: { ...(prefs.email ?? {}) },
      inApp: { ...(prefs.inApp ?? {}) },
    };
    next[channel]![event.key] = value;
    if (event.key === "meeting_reminder") {
      // Both channels off switches the reminder job off (C9); either on switches it on.
      const other: NotificationChannel = channel === "email" ? "inApp" : "email";
      const otherOn = reminders.enabled && channelEnabled(next, event, other);
      if (!reminders.enabled && value) next[other]![event.key] = false;
      void save(next, { ...reminders, enabled: value || otherOn }, channel);
      return;
    }
    void save(next, reminders, channel);
  }

  const channelName = (channel: NotificationChannel) =>
    channel === "email" ? t("cap.notificationsTab.matrix.email") : t("cap.notificationsTab.matrix.inApp");

  const reminderEvent = eventByKey("meeting_reminder");
  const reminderOn = !!reminderEvent && (isOn(reminderEvent, "email") || isOn(reminderEvent, "inApp"));

  function row(event: NotificationEvent, channel: NotificationChannel, label: string, description: string, last: boolean) {
    return (
      <SettingsRow
        key={`${channel}-${event.key}`}
        last={last}
        title={label}
        description={description}
        extra={
          <>
            {event.key === "meeting_reminder" && reminderOn ? (
              <label className="mt-1.5 flex items-center gap-2 text-[0.75rem] text-[var(--ink-2)]">
                {t("cap.notificationsTab.matrix.howLong")}
                <select
                  value={reminders.minutes}
                  disabled={!loaded}
                  onChange={(e) => void save(prefs, { ...reminders, minutes: Number(e.target.value) }, channel)}
                  className="field field-outline h-8 w-28 py-0 text-[0.75rem]"
                >
                  {REMINDER_MINUTES.map((m) => (
                    <option key={m} value={m}>
                      {t("cap.notificationsTab.matrix.minutes", { n: m })}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {event.required ? (
              <p className="mt-0.5 text-[0.6875rem] text-[var(--faint)]">{t("cap.notificationsTab.matrix.alwaysOn")}</p>
            ) : null}
          </>
        }
        control={
          <Toggle
            label={t("cap.notificationsTab.matrix.toggle", { event: label, channel: channelName(channel) })}
            checked={isOn(event, channel)}
            disabled={!!event.required || !loaded || (channel === "email" && !emailAvailable)}
            onChange={() => toggle(event, channel)}
          />
        }
      />
    );
  }

  function card(channel: NotificationChannel) {
    const primary: readonly string[] = channel === "email" ? EMAIL_ROWS : IN_APP_ROWS;
    const area = channel === "email" ? "email" : "inApp";
    const rest = NOTIFICATION_EVENTS.filter((e) => !primary.includes(e.key));
    return (
      <SettingsCard
        icon={channel === "email" ? <Mail size={18} variant="Bold" /> : <Bell size={18} variant="Bold" />}
        title={t(`cap.notificationsTab.${area}.title` as TKey)}
        subtitle={t(`cap.notificationsTab.${area}.subtitle` as TKey)}
      >
        {channel === "email" && !emailAvailable ? (
          <p className="mt-4 rounded-xl bg-[var(--sunken)] p-3 text-[0.75rem] leading-5 text-[var(--ink-2)]">
            {t("cap.notificationsTab.matrix.noEmail")}
          </p>
        ) : null}
        {primary.map((key, i) => {
          const event = eventByKey(key);
          return event
            ? row(
                event,
                channel,
                t(`cap.notificationsTab.${area}.rows.${key}.label` as TKey),
                t(`cap.notificationsTab.${area}.rows.${key}.description` as TKey),
                i === primary.length - 1,
              )
            : null;
        })}
        {rest.length ? (
          <details className="group border-t border-[var(--line)] pt-3">
            <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded text-[0.75rem] font-medium text-[var(--accent-brand)] hover:underline focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] [&::-webkit-details-marker]:hidden">
              <ChevronDown size={14} className="transition-transform group-open:rotate-180" />
              {t(`cap.notificationsTab.${area}.more` as TKey)}
            </summary>
            {rest.map((event, i) => row(event, channel, t(eventLabelKey(event)), t(eventDescriptionKey(event)), i === rest.length - 1))}
          </details>
        ) : null}
        <StatusLine
          tone={status?.channel === channel ? status.tone : undefined}
          text={status?.channel === channel ? status.text : null}
        />
      </SettingsCard>
    );
  }

  return (
    <>
      {card("email")}
      {card("inApp")}
    </>
  );
}

// ---------------------------------------------------------------------------
// Summary delivery
// ---------------------------------------------------------------------------
function DeliverySection({ settings }: { settings: ReturnType<typeof useDeliverySettings> }) {
  const t = useT();
  const { delivery, meetingSettings, set } = useStore();
  const [status, setStatus] = useState<Status>(null);
  const [waForm, setWaForm] = useState(false);
  const s = settings.data;

  async function run(label: string, fn: () => Promise<void>) {
    setStatus({ tone: "busy", text: t("common.saving") });
    try {
      await fn();
      setStatus({ tone: "ok", text: label });
    } catch (err) {
      setStatus({
        tone: "error",
        text:
          err instanceof ApiError && err.code === "forbidden"
            ? t("cap.notificationsTab.forbidden")
            : t("cap.common.saveFailed"),
      });
    }
  }

  const setEmail = (on: boolean) =>
    run(t("common.saved"), async () => {
      await api("/preferences", { method: "PATCH", json: { deliver_email: on } });
      set("delivery", { ...delivery, email: on });
      settings.setData((d) => (d ? { ...d, channels: { ...d.channels, email: on } } : d));
    });

  const setUserDefault = (value: string) =>
    run(t("cap.notificationsTab.userDefaultUpdated"), async () => {
      const next = await api<DeliverySettings>("/delivery/settings", {
        method: "PUT",
        json: { recipients: value === "default" ? null : value },
      });
      settings.setData(next);
      set("meetingSettings", { ...meetingSettings, recipients: next.recipients.effective });
    });

  const styleCopy = SUMMARY_STYLE_COPY[t.locale];
  const selectedStyle = whatsappSummaryStyle(s?.summary_style);
  const setSummaryStyle = (style: WhatsappSummaryStyle) => run(t("common.saved"), async () => {
    const next = await api<DeliverySettings>("/delivery/settings", {method:"PUT",json:{summary_style:style}});
    settings.setData(next);
  });

  const setWorkspaceDefault = (value: RecipientMode) =>
    run(t("cap.notificationsTab.workspaceDefaultUpdated"), async () => {
      await api("/workspace", { method: "PATCH", json: { default_recipients: value } });
      await settings.reload();
    });

  const disconnect = () =>
    run(t("cap.notificationsTab.waDisconnected"), async () => {
      await api("/delivery/whatsapp", { method: "DELETE" });
      set("delivery", { ...delivery, whatsapp: false, phone: "" });
      await settings.reload();
    });

  const waReason = s
    ? !s.capabilities.whatsapp
      ? t("cap.whatsapp.errors.notConfigured")
      : !s.plan.delivery
        ? t("cap.whatsapp.errors.plan")
        : undefined
    : undefined;

  return (
    <SettingsCard
      icon={<Send size={18} variant="Bold" />}
      title={t("cap.notificationsTab.delivery.title")}
      subtitle={t("cap.notificationsTab.delivery.subtitle")}
    >
      {settings.loading && !s ? (
        <p role="status" className="flex items-center gap-2 pt-4 text-[0.8125rem] text-[var(--muted)]">
          <Spinner size={14} /> {t("cap.common.loading")}
        </p>
      ) : settings.error || !s ? (
        <p role="alert" className="pt-4 text-[0.8125rem] text-[var(--color-danger)]">
          {t("cap.notificationsTab.delivery.loadFailed")}{" "}
          <button type="button" className="underline" onClick={() => void settings.reload()}>
            {t("common.retry")}
          </button>
        </p>
      ) : (
        <>
          {!s.plan.delivery ? (
            <p className="mt-4 rounded-xl bg-[var(--sunken)] p-3 text-[0.75rem] leading-5 text-[var(--ink-2)]">
              {t.rich("cap.notificationsTab.delivery.notInPlan", { whatsapp: <bdi>WhatsApp</bdi> })}
            </p>
          ) : null}

          <SettingsRow
            title={t("cap.notificationsTab.delivery.emailTitle")}
            description={
              s.capabilities.email ? t("cap.notificationsTab.delivery.emailDesc") : t("cap.deliveryModal.emailNotConfigured")
            }
            control={
              <Toggle
                label={t("cap.notificationsTab.delivery.emailTitle")}
                checked={s.channels.email}
                onChange={(v) => void setEmail(v)}
              />
            }
          />

          <div className="border-b border-[var(--line)] py-4">
            <div className="flex items-center gap-4">
              <WhatsAppMark size={19} />
              <div className="min-w-0 flex-1">
                <div className="text-[0.875rem] font-bold text-[var(--ink)]">{t("cap.notificationsTab.delivery.waTitle")}</div>
                <p className="mt-0.5 text-[0.75rem] leading-5 text-[var(--muted)]">
                  {s.channels.whatsapp && s.channels.phone_masked ? (
                    <>
                      {t.rich("cap.notificationsTab.delivery.connectedTo", {
                        phone: <bdi dir="ltr">{s.channels.phone_masked}</bdi>,
                      })}
                      {s.channels.consented_at
                        ? t.rich("cap.notificationsTab.delivery.consentedAt", {
                            date: <bdi>{formatDate(s.channels.consented_at, t.locale)}</bdi>,
                          })
                        : null}
                    </>
                  ) : (
                    t("cap.notificationsTab.delivery.waDesc")
                  )}
                </p>
              </div>
              {s.channels.whatsapp ? (
                <PillButton onClick={() => void disconnect()}>{t("cap.common.disconnect")}</PillButton>
              ) : !waForm ? (
                <PillButton onClick={() => setWaForm(true)}>{t("cap.common.connect")}</PillButton>
              ) : null}
            </div>
            {!s.channels.whatsapp && waForm ? (
              <div className="mt-3">
                <WhatsAppOptIn
                  surface="settings_notifications"
                  available={!waReason}
                  unavailableReason={waReason}
                  onDone={() => {
                    set("delivery", { ...delivery, whatsapp: true, phone: "" });
                    setWaForm(false);
                    setStatus({ tone: "ok", text: t("cap.notificationsTab.waConnected") });
                    void settings.reload();
                  }}
                  onCancel={() => setWaForm(false)}
                />
              </div>
            ) : null}
          </div>

          <div className="border-b border-[var(--line)] py-4">
            <label htmlFor="whatsapp-summary-style" className="text-[0.875rem] font-bold">{styleCopy.title}</label>
            <p className="mt-1 text-[0.75rem] text-[var(--muted)]">{styleCopy.description}</p>
            <select id="whatsapp-summary-style" value={selectedStyle} disabled={status?.tone === "busy"}
              onChange={e => void setSummaryStyle(e.target.value as WhatsappSummaryStyle)}
              className="field field-outline mt-3 w-full sm:w-64">
              {WHATSAPP_SUMMARY_STYLES.map(style => <option key={style} value={style}>{styleCopy[style]}</option>)}
            </select>
            <p className="mt-2 text-[0.75rem] text-[var(--muted)]">{styleCopy[`${selectedStyle}Desc`]}</p>
            <div className="mt-3 max-w-md rounded-2xl border border-[var(--line)] bg-[var(--sunken)] p-4 text-[0.8125rem] leading-6" aria-live="polite">
              <strong>{styleCopy[`${selectedStyle}Intro`]}</strong>
              <p>{styleCopy.exampleTitle}</p>
              {selectedStyle !== "brief" ? <ul className="my-2 list-inside list-disc"><li>{styleCopy.examplePoint}</li><li>{styleCopy.examplePoint2}</li></ul> : null}
              <p className="mt-2">{styleCopy.footer}</p>
              <div className="mt-3 border-t border-[var(--line)] pt-2 text-center font-bold text-[var(--color-brand-500)]">{styleCopy.button}</div>
            </div>
            {!s.capabilities.summary_styles ? <p className="mt-2 text-[0.75rem] text-[var(--muted)]">{styleCopy.pending}</p> : null}
          </div>

          <SettingsRow
            title={t("cap.notificationsTab.delivery.userTitle")}
            description={t("cap.notificationsTab.delivery.userDesc")}
            control={
              <select
                aria-label={t("cap.notificationsTab.delivery.userAria")}
                value={s.recipients.user_default ?? "default"}
                onChange={(e) => void setUserDefault(e.target.value)}
                className="field field-outline w-56 max-w-full py-1.5"
              >
                <option value="default">
                  {t("cap.notificationsTab.delivery.sameAsWorkspace", {
                    mode: t(recipientModeKey(s.recipients.workspace_default)),
                  })}
                </option>
                <option value="owner_only">{t("onboarding.defaults.onlyMe")}</option>
                <option value="owner_and_organiser">{t("onboarding.defaults.meAndOrganiser")}</option>
                <option value="all_participants">{t("onboarding.defaults.everyone")}</option>
              </select>
            }
          />

          <SettingsRow
            title={t("cap.notificationsTab.delivery.workspaceTitle")}
            description={
              s.recipients.can_edit_workspace
                ? t("cap.notificationsTab.delivery.workspaceDescEdit")
                : t("cap.notificationsTab.delivery.workspaceDescRead")
            }
            control={
              s.recipients.can_edit_workspace ? (
                <select
                  aria-label={t("cap.notificationsTab.delivery.workspaceAria")}
                  value={s.recipients.workspace_default}
                  onChange={(e) => void setWorkspaceDefault(e.target.value as RecipientMode)}
                  className="field field-outline w-56 max-w-full py-1.5"
                >
                  <option value="owner_only">{t("cap.recipients.mode.owner_only")}</option>
                  <option value="owner_and_organiser">{t("cap.recipients.mode.owner_and_organiser")}</option>
                  <option value="all_participants">{t("cap.recipients.mode.all_participants")}</option>
                </select>
              ) : (
                <span className="text-[0.8125rem] text-[var(--ink-2)]">{t(recipientModeKey(s.recipients.workspace_default))}</span>
              )
            }
          />

          <div className="pt-4 text-[0.75rem] leading-5 text-[var(--ink-2)]">
            <p>
              {t.rich("cap.notificationsTab.delivery.precedence", {
                label: <strong className="font-bold">{t("cap.notificationsTab.delivery.precedenceLabel")}</strong>,
                mode: <strong className="font-bold">{t(recipientModeKey(s.recipients.effective))}</strong>,
              })}
            </p>
            <p className="mt-1 text-[var(--muted)]">
              {s.confirmation.confirmed_at
                ? t.rich("cap.recipients.confirmedAt", {
                    when: <bdi>{formatDateTime(s.confirmation.confirmed_at, t.locale)}</bdi>,
                  })
                : t("cap.notificationsTab.delivery.notConfirmed")}
            </p>
          </div>
        </>
      )}
      <StatusLine tone={status?.tone} text={status?.text} />
    </SettingsCard>
  );
}

// ---------------------------------------------------------------------------
// Suppression list. FR-DLV-004
// ---------------------------------------------------------------------------
interface SuppressionRow {
  id: string;
  email: string;
  reason: "manual" | "hard_bounce" | "complaint" | "unsubscribed";
  note: string | null;
  created_at: string;
  created_by_name: string | null;
}

const REASONS = new Set(["manual", "hard_bounce", "complaint", "unsubscribed"]);

function SuppressionSection() {
  const t = useT();
  const [rows, setRows] = useState<SuppressionRow[] | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const [error, setError] = useState(false);
  const [address, setAddress] = useState("");
  const [note, setNote] = useState("");
  const [status, setStatus] = useState<Status>(null);

  const load = useCallback(async () => {
    try {
      const res = await api<{ data: SuppressionRow[]; can_edit: boolean }>("/delivery/suppressions");
      setRows(res.data);
      setCanEdit(res.can_edit);
      setError(false);
    } catch {
      setError(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!address.trim()) return;
    setStatus({ tone: "busy", text: t("cap.notificationsTab.suppression.adding") });
    try {
      await api("/delivery/suppressions", { method: "POST", json: { email: address.trim(), note: note.trim() || undefined } });
      setAddress("");
      setNote("");
      setStatus({ tone: "ok", text: t("cap.notificationsTab.suppression.added") });
      await load();
    } catch (err) {
      setStatus({
        tone: "error",
        text:
          err instanceof ApiError && err.meta.code === "already_suppressed"
            ? t("cap.notificationsTab.suppression.already")
            : err instanceof ApiError && err.code === "validation_failed"
              ? t("team.invite.invalid")
              : t("cap.notificationsTab.suppression.addFailed"),
      });
    }
  }

  async function remove(id: string) {
    setStatus({ tone: "busy", text: t("cap.notificationsTab.suppression.removing") });
    try {
      await api(`/delivery/suppressions/${encodeURIComponent(id)}`, { method: "DELETE" });
      setRows((r) => (r ? r.filter((x) => x.id !== id) : r));
      setStatus({ tone: "ok", text: t("cap.notificationsTab.suppression.removed") });
    } catch {
      setStatus({ tone: "error", text: t("cap.notificationsTab.suppression.removeFailed") });
    }
  }

  return (
    <SettingsCard
      icon={<Shield size={18} variant="Bold" />}
      title={t("cap.notificationsTab.suppression.title")}
      subtitle={t("cap.notificationsTab.suppression.subtitle")}
    >
      <div className="pt-4">
        {error ? (
          <p role="alert" className="text-[0.8125rem] text-[var(--color-danger)]">
            {t("cap.notificationsTab.suppression.loadFailed")}{" "}
            <button type="button" className="underline" onClick={() => void load()}>
              {t("common.retry")}
            </button>
          </p>
        ) : rows === null ? (
          <p role="status" className="flex items-center gap-2 text-[0.8125rem] text-[var(--muted)]">
            <Spinner size={14} /> {t("cap.common.loading")}
          </p>
        ) : rows.length === 0 ? (
          <p className="text-[0.8125rem] text-[var(--muted)]">{t("cap.notificationsTab.suppression.empty")}</p>
        ) : (
          <ul className="divide-y divide-[var(--line)] overflow-hidden rounded-xl border border-[var(--line)]">
            {rows.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3.5 py-2.5 text-[0.8125rem]">
                <span className="min-w-0 flex-1 truncate text-[var(--ink)]" dir="ltr" style={{ textAlign: "start" }}>
                  <bdi>{r.email}</bdi>
                </span>
                <span className="text-[0.75rem] text-[var(--muted)]">
                  {REASONS.has(r.reason) ? t(`cap.notificationsTab.suppression.reason.${r.reason}` as TKey) : r.reason} ·{" "}
                  <bdi>{formatDate(r.created_at, t.locale)}</bdi>
                </span>
                {canEdit ? (
                  <button
                    type="button"
                    onClick={() => void remove(r.id)}
                    aria-label={t("cap.notificationsTab.suppression.removeAria", { email: r.email })}
                    className="grid size-7 shrink-0 place-items-center rounded-lg text-[var(--muted)] hover:bg-[var(--color-danger-soft)] hover:text-[var(--color-danger)]"
                  >
                    <Trash2 size={14} />
                  </button>
                ) : null}
                {r.note ? (
                  <span className="w-full text-[0.75rem] text-[var(--muted)]" dir="auto">
                    {r.note}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        )}

        {canEdit ? (
          <form onSubmit={(e) => void add(e)} className="mt-4 flex flex-wrap items-end gap-2">
            <div className="min-w-[14rem] flex-1 space-y-1.5">
              <label htmlFor="suppress-email" className="block text-[0.8125rem] font-medium text-[var(--ink-2)]">
                {t("cap.notificationsTab.suppression.addLabel")}
              </label>
              <input
                id="suppress-email"
                type="email"
                dir="ltr"
                className="field field-outline"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                placeholder="name@example.com"
              />
            </div>
            <div className="min-w-[10rem] flex-1 space-y-1.5">
              <label htmlFor="suppress-note" className="block text-[0.8125rem] font-medium text-[var(--ink-2)]">
                {t("cap.notificationsTab.suppression.noteLabel")}
              </label>
              <input
                id="suppress-note"
                className="field field-outline"
                maxLength={300}
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </div>
            <Button type="submit" size="md" disabled={!address.trim()}>
              {t("cap.common.add")}
            </Button>
          </form>
        ) : rows && rows.length >= 0 ? (
          <p className="mt-3 text-[0.75rem] text-[var(--muted)]">{t("cap.notificationsTab.suppression.adminsOnly")}</p>
        ) : null}
      </div>
      <StatusLine tone={status?.tone} text={status?.text} />
    </SettingsCard>
  );
}

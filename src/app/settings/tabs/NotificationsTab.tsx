"use client";

import { useCallback, useEffect, useState } from "react";
import { Bell, Mail, Shield, Trash2 } from "@/components/icons";
import { WhatsAppMark } from "@/components/icons/brands";
import { Button } from "@/components/ui/Button";
import { SectionCard, Toggle } from "@/components/ui/primitives";
import { Spinner } from "@/components/ui/Spinner";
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
 *   - summary delivery: channels, the user's recipients default and the
 *     workspace default, and the precedence between them;
 *   - the full matrix of notification events × email / in-app, which the
 *     server's notify() now reads (it used to save switches nothing read);
 *   - the workspace suppression list.
 */
export function NotificationsTab() {
  const settings = useDeliverySettings(true);
  return (
    <>
      <DeliverySection settings={settings} />
      <NotificationMatrix emailAvailable={settings.data?.capabilities.email ?? true} />
      <SuppressionSection />
    </>
  );
}

function Status({ state }: { state: { tone: "ok" | "error" | "busy"; text: string } | null }) {
  return (
    <p role="status" aria-live="polite" className="min-h-[1.25rem] px-6 pb-3 text-[0.75rem]">
      {state ? (
        <span
          className={
            state.tone === "ok"
              ? "text-[var(--color-ok)]"
              : state.tone === "error"
                ? "text-[var(--color-danger)]"
                : "text-[var(--muted)]"
          }
        >
          {state.text}
        </span>
      ) : null}
    </p>
  );
}

// ---------------------------------------------------------------------------
// Summary delivery
// ---------------------------------------------------------------------------
function DeliverySection({ settings }: { settings: ReturnType<typeof useDeliverySettings> }) {
  const t = useT();
  const { delivery, meetingSettings, set } = useStore();
  const [status, setStatus] = useState<{ tone: "ok" | "error" | "busy"; text: string } | null>(null);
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
    <SectionCard
      icon={<Mail size={17} />}
      title={t("cap.notificationsTab.delivery.title")}
      subtitle={t("cap.notificationsTab.delivery.subtitle")}
    >
      {settings.loading && !s ? (
        <p role="status" className="flex items-center gap-2 px-6 pb-5 text-[0.8125rem] text-[var(--muted)]">
          <Spinner size={14} /> {t("cap.common.loading")}
        </p>
      ) : settings.error || !s ? (
        <p role="alert" className="px-6 pb-5 text-[0.8125rem] text-[var(--color-danger)]">
          {t("cap.notificationsTab.delivery.loadFailed")}{" "}
          <button type="button" className="underline" onClick={() => void settings.reload()}>
            {t("common.retry")}
          </button>
        </p>
      ) : (
        <div className="border-t border-[var(--line)]">
          {!s.plan.delivery ? (
            <p className="mx-6 mt-4 rounded-xl bg-[var(--sunken)] p-3 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
              {t.rich("cap.notificationsTab.delivery.notInPlan", { whatsapp: <bdi>WhatsApp</bdi> })}
            </p>
          ) : null}

          <Row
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

          <div className="border-b border-[var(--line)] px-6 py-4">
            <div className="flex items-center gap-4">
              <WhatsAppMark size={19} />
              <div className="min-w-0 flex-1">
                <div className="text-[0.9rem] font-semibold text-[var(--ink)]">{t("cap.notificationsTab.delivery.waTitle")}</div>
                <p className="mt-0.5 text-[0.8125rem] text-[var(--muted)]">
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
                <Button size="sm" variant="secondary" onClick={() => void disconnect()}>
                  {t("cap.common.disconnect")}
                </Button>
              ) : !waForm ? (
                <Button size="sm" variant="secondary" onClick={() => setWaForm(true)}>
                  {t("cap.common.connect")}
                </Button>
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

          <Row
            title={t("cap.notificationsTab.delivery.userTitle")}
            description={t("cap.notificationsTab.delivery.userDesc")}
            control={
              <select
                aria-label={t("cap.notificationsTab.delivery.userAria")}
                value={s.recipients.user_default ?? "default"}
                onChange={(e) => void setUserDefault(e.target.value)}
                className="field field-outline w-56 max-w-full"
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

          <Row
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
                  className="field field-outline w-56 max-w-full"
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

          <div className="px-6 py-4 text-[0.8125rem] leading-6 text-[var(--ink-2)]">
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
        </div>
      )}
      <Status state={status} />
    </SectionCard>
  );
}

function Row({ title, description, control }: { title: string; description: string; control: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-[var(--line)] px-6 py-4">
      <div className="min-w-0 flex-1">
        <div className="text-[0.9rem] font-semibold text-[var(--ink)]">{title}</div>
        <p className="mt-0.5 text-[0.8125rem] leading-5 text-[var(--muted)]">{description}</p>
      </div>
      <div className="shrink-0">{control}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The notification matrix. FR-NOT-003 (every C8 event × email / in-app) and
// FR-NOT-004 (reminders: C9 reminders_enabled / reminder_minutes).
// ---------------------------------------------------------------------------
const REMINDER_MINUTES = [5, 10, 15, 30, 60];

interface MePrefs {
  preferences: (Record<string, unknown> & { notification_prefs?: NotificationPrefsJson | null }) | null;
}

function NotificationMatrix({ emailAvailable }: { emailAvailable: boolean }) {
  const t = useT();
  const { notifications, set } = useStore();
  const [prefs, setPrefs] = useState<NotificationPrefsJson>({ email: notifications.email, inApp: notifications.inApp });
  const [reminders, setReminders] = useState<{ enabled: boolean; minutes: number }>({ enabled: false, minutes: 10 });
  const [loaded, setLoaded] = useState(false);
  const [status, setStatus] = useState<{ tone: "ok" | "error" | "busy"; text: string } | null>(null);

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

  async function save(next: NotificationPrefsJson, nextReminders: { enabled: boolean; minutes: number }) {
    const before = { prefs, reminders };
    setPrefs(next);
    setReminders(nextReminders);
    setStatus({ tone: "busy", text: t("common.saving") });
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
      setStatus({ tone: "ok", text: t("common.saved") });
    } catch {
      setPrefs(before.prefs);
      setReminders(before.reminders);
      setStatus({ tone: "error", text: t("cap.common.saveFailed") });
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
      void save(next, { ...reminders, enabled: value || otherOn });
      return;
    }
    void save(next, reminders);
  }

  const channelName = (channel: NotificationChannel) =>
    channel === "email" ? t("cap.notificationsTab.matrix.email") : t("cap.notificationsTab.matrix.inApp");

  return (
    <SectionCard
      icon={<Bell size={17} />}
      title={t("cap.notificationsTab.matrix.title")}
      subtitle={t("cap.notificationsTab.matrix.subtitle")}
    >
      {!emailAvailable ? (
        <p className="mx-6 mb-3 rounded-xl bg-[var(--sunken)] p-3 text-[0.8125rem] text-[var(--ink-2)]">
          {t("cap.notificationsTab.matrix.noEmail")}
        </p>
      ) : null}
      <div className="overflow-x-auto border-t border-[var(--line)]">
        <table className="w-full text-start">
          <caption className="sr-only">{t("cap.notificationsTab.matrix.caption")}</caption>
          <thead>
            <tr className="border-b border-[var(--line)] text-[0.75rem] text-[var(--muted)]">
              <th scope="col" className="px-6 py-2 text-start font-medium">
                {t("cap.notificationsTab.matrix.event")}
              </th>
              <th scope="col" className="w-20 px-2 py-2 text-center font-medium">
                {t("cap.notificationsTab.matrix.email")}
              </th>
              <th scope="col" className="w-24 px-2 py-2 text-center font-medium">
                {t("cap.notificationsTab.matrix.inApp")}
              </th>
            </tr>
          </thead>
          <tbody>
            {NOTIFICATION_EVENTS.map((event) => (
              <tr key={event.key} className="border-b border-[var(--line)] last:border-b-0">
                <th scope="row" className="px-6 py-3 text-start align-top font-normal">
                  <div className="text-[0.875rem] font-semibold text-[var(--ink)]">{t(eventLabelKey(event))}</div>
                  <p className="mt-0.5 text-[0.75rem] leading-5 text-[var(--muted)]">{t(eventDescriptionKey(event))}</p>
                  {event.key === "meeting_reminder" ? (
                    <label className="mt-1.5 flex items-center gap-2 text-[0.75rem] text-[var(--ink-2)]">
                      {t("cap.notificationsTab.matrix.howLong")}
                      <select
                        value={reminders.minutes}
                        disabled={!loaded}
                        onChange={(e) => void save(prefs, { ...reminders, minutes: Number(e.target.value) })}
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
                </th>
                {(["email", "inApp"] as const).map((channel) => (
                  <td key={channel} className="px-2 py-3 text-center align-top">
                    <span className="inline-flex">
                      <Toggle
                        label={t("cap.notificationsTab.matrix.toggle", {
                          event: t(eventLabelKey(event)),
                          channel: channelName(channel),
                        })}
                        checked={isOn(event, channel)}
                        disabled={!!event.required || !loaded || (channel === "email" && !emailAvailable)}
                        onChange={() => toggle(event, channel)}
                      />
                    </span>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Status state={status} />
    </SectionCard>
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
  const [status, setStatus] = useState<{ tone: "ok" | "error" | "busy"; text: string } | null>(null);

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
    <SectionCard
      icon={<Shield size={17} />}
      title={t("cap.notificationsTab.suppression.title")}
      subtitle={t("cap.notificationsTab.suppression.subtitle")}
    >
      <div className="border-t border-[var(--line)] px-6 py-4">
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
      <Status state={status} />
    </SectionCard>
  );
}

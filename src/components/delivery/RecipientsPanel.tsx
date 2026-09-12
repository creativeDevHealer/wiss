"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { CircleCheck, Mail, Send, Smartphone, TriangleAlert, Users } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { Pill } from "@/components/ui/primitives";
import { Spinner } from "@/components/ui/Spinner";
import { formatDateTime } from "@/lib/format";
import { useT, type Translator } from "@/lib/i18n/client";
import { translate, type TKey } from "@/lib/i18n/translate";
import { api, ApiError } from "@/lib/store";

/**
 * Who receives this meeting's summary. C20, FR-DLV-002, FR-DLV-003.
 *
 * The per-session override, the exact address list with what will happen to
 * each address and why, the one-time "all participants" confirmation, and the
 * delivery history. Meetings mounts it in the meeting workspace; the
 * confirmation link in the owner's notification opens it on its own page.
 */

export type RecipientMode = "owner_only" | "owner_and_organiser" | "all_participants";

/** The dictionary key naming a recipients mode (cap.recipients.mode.*). */
export function recipientModeKey(mode: RecipientMode): TKey {
  return `cap.recipients.mode.${mode}` as TKey;
}

/** Hebrew labels, kept for existing imports; prefer t(recipientModeKey(mode)). */
export const RECIPIENT_MODE_LABEL: Record<RecipientMode, string> = {
  owner_only: translate("he", recipientModeKey("owner_only")),
  owner_and_organiser: translate("he", recipientModeKey("owner_and_organiser")),
  all_participants: translate("he", recipientModeKey("all_participants")),
};

type Tone = "ok" | "warn" | "neutral" | "danger" | "brand";

const STATUS_TONE: Record<string, Tone> = {
  will_send: "ok",
  needs_confirmation: "warn",
  blocked: "danger",
  owner_email_off: "neutral",
  plan_required: "neutral",
  paused: "neutral",
  not_configured: "neutral",
};

const DELIVERY_STATUSES = new Set(["queued", "awaiting_confirmation", "sent", "delivered", "failed", "suppressed"]);
const BLOCK_REASONS = new Set(["manual", "hard_bounce", "complaint", "unsubscribed", "bounced_recently"]);
const DELIVERY_ERRORS = new Set([
  "plan_required",
  "deliveries_paused",
  "not_configured",
  "hard_bounce",
  "invalid_recipient",
  "complaint",
  "soft_bounce",
  "recipients_changed",
  "consent_revoked",
  "suppressed",
  "manual",
  "unsubscribed",
  "bounced_recently",
  "session_gone",
  "no_summary",
  "recipient_erased",
  "send_failed",
  "provider_rejected",
  "template_rejected",
]);

/** Delivery codes (notify.ts, workers/deliver.ts, the webhook) → words; unknown codes read as a failed send. */
export function deliveryErrorText(code: string, t: Translator): string {
  return t(`cap.recipients.error.${DELIVERY_ERRORS.has(code) ? code : "send_failed"}` as TKey);
}

interface RecipientRow {
  email: string;
  role: "owner" | "organiser" | "participant";
  status: string;
  reason: string | null;
}

interface DeliveryRow {
  id: string;
  channel: "email" | "whatsapp" | "in_app";
  recipient: string;
  status: string;
  error_code: string | null;
  summary_version: number | null;
  created_at: string;
  settled_at: string | null;
}

interface RecipientsPayload {
  session: { id: string; title: string; status: string };
  can_write: boolean;
  mode: RecipientMode;
  source: "session" | "user" | "workspace";
  override?: RecipientMode | null;
  user_default?: RecipientMode | null;
  workspace_default?: RecipientMode;
  recipients?: RecipientRow[];
  confirmation?: {
    required: boolean;
    confirmed_at: string | null;
    confirmed_by_name: string | null;
    pending: string[];
  };
  deliveries?: DeliveryRow[];
  plan?: { delivery: boolean };
  paused?: boolean;
  capabilities?: { email: boolean; whatsapp: boolean };
}

export function RecipientsPanel({
  sessionId,
  highlightConfirm = false,
  onChange,
}: {
  sessionId: string;
  /** Opened from the confirmation notification: lead with the confirmation. */
  highlightConfirm?: boolean;
  onChange?: () => void;
}) {
  const t = useT();
  const [data, setData] = useState<RecipientsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<null | "mode" | "confirm" | "send">(null);
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setData(await api<RecipientsPayload>(`/sessions/${encodeURIComponent(sessionId)}/recipients`));
    } catch (err) {
      setError(err instanceof ApiError ? err.code : "network");
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function changeMode(value: string) {
    setBusy("mode");
    setNotice(null);
    try {
      const next = await api<RecipientsPayload>(`/sessions/${encodeURIComponent(sessionId)}/recipients`, {
        method: "PUT",
        json: { mode: value === "default" ? null : value },
      });
      setData(next);
      setNotice({ tone: "ok", text: t("cap.recipients.notices.updated") });
      onChange?.();
    } catch (err) {
      setNotice({ tone: "error", text: describeError(err, t("cap.recipients.notices.saveFailed"), t) });
    } finally {
      setBusy(null);
    }
  }

  async function confirm() {
    if (!data?.confirmation) return;
    setBusy("confirm");
    setNotice(null);
    try {
      const next = await api<RecipientsPayload & { reconciled?: { released: number } }>(
        `/sessions/${encodeURIComponent(sessionId)}/recipients/confirm`,
        { method: "POST", json: { addresses: data.confirmation.pending } },
      );
      setData(next);
      const released = next.reconciled?.released ?? 0;
      setNotice({
        tone: "ok",
        text: released
          ? t("cap.recipients.notices.released", { n: released })
          : t("cap.recipients.notices.confirmedFuture"),
      });
      onChange?.();
    } catch (err) {
      if (err instanceof ApiError && err.meta.code === "recipients_changed") {
        await load();
        setNotice({ tone: "error", text: t("cap.recipients.notices.changed") });
      } else {
        setNotice({ tone: "error", text: describeError(err, t("cap.recipients.notices.confirmFailed"), t) });
      }
    } finally {
      setBusy(null);
    }
  }

  async function sendNow() {
    setBusy("send");
    setNotice(null);
    try {
      const next = await api<RecipientsPayload & { queued: number; held: number }>(
        `/sessions/${encodeURIComponent(sessionId)}/deliveries`,
        { method: "POST", json: {} },
      );
      setData(next);
      setNotice({
        tone: "ok",
        text:
          next.queued > 0
            ? t("cap.recipients.notices.sent", { n: next.queued })
            : next.held > 0
              ? t("cap.recipients.notices.held")
              : t("cap.recipients.notices.allHave"),
      });
      onChange?.();
    } catch (err) {
      setNotice({ tone: "error", text: describeError(err, t("cap.recipients.notices.sendFailed"), t) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <section aria-labelledby={`recipients-${sessionId}`} className="surface p-5 text-start">
      <header className="mb-3 flex items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-[var(--tint-brand)] text-[var(--accent-brand)]">
          <Users size={17} />
        </span>
        <div className="min-w-0">
          <h2 id={`recipients-${sessionId}`} className="text-[0.95rem] font-bold text-[var(--ink)]">
            {t("cap.recipients.title")}
          </h2>
          {data ? (
            <p className="mt-0.5 text-[0.8125rem] text-[var(--muted)]">
              {t(recipientModeKey(data.mode))} · {t(`cap.recipients.source.${data.source}` as TKey)}
            </p>
          ) : null}
        </div>
      </header>

      {loading ? (
        <p role="status" className="flex items-center gap-2 text-[0.8125rem] text-[var(--muted)]">
          <Spinner size={14} /> {t("cap.recipients.loading")}
        </p>
      ) : error ? (
        <div role="alert" className="rounded-xl bg-[var(--color-danger-soft)] p-3 text-[0.8125rem] text-[var(--color-danger)]">
          {error === "unauthenticated" ? (
            <>
              {t("cap.recipients.signIn")}{" "}
              <Link href={`/login?next=${encodeURIComponent(`/deliveries/confirm/${sessionId}`)}`} className="underline">
                {t("cap.recipients.signInLink")}
              </Link>
            </>
          ) : error === "not_found" ? (
            t("cap.common.notFound")
          ) : (
            <>
              {t("cap.recipients.loadFailed")}{" "}
              <button type="button" onClick={() => void load()} className="underline">
                {t("common.retry")}
              </button>
            </>
          )}
        </div>
      ) : data && !data.can_write ? (
        <p className="text-[0.8125rem] leading-6 text-[var(--ink-2)]">{t("cap.recipients.ownersOnly")}</p>
      ) : data ? (
        <Body
          data={data}
          busy={busy}
          highlightConfirm={highlightConfirm}
          onMode={changeMode}
          onConfirm={confirm}
          onSend={sendNow}
        />
      ) : null}

      <p aria-live="polite" className="mt-3 min-h-[1.25rem] text-[0.8125rem]">
        {notice ? (
          <span className={notice.tone === "ok" ? "text-[var(--color-ok)]" : "text-[var(--color-danger)]"}>
            {notice.text}
          </span>
        ) : null}
      </p>
    </section>
  );
}

function Body({
  data,
  busy,
  highlightConfirm,
  onMode,
  onConfirm,
  onSend,
}: {
  data: RecipientsPayload;
  busy: null | "mode" | "confirm" | "send";
  highlightConfirm: boolean;
  onMode: (value: string) => void;
  onConfirm: () => void;
  onSend: () => void;
}) {
  const t = useT();
  const recipients = data.recipients ?? [];
  const pending = data.confirmation?.pending ?? [];
  const defaultMode = data.user_default ?? data.workspace_default ?? "owner_only";
  const selectId = `recipients-mode-${data.session.id}`;

  const confirmCard =
    pending.length > 0 ? (
      <div className="rounded-xl border border-[var(--color-warn)]/30 bg-[var(--color-warn-soft)] p-3.5">
        <p className="flex items-start gap-2 text-[0.8125rem] font-bold leading-5 text-[var(--color-warn)]">
          <TriangleAlert size={16} className="mt-0.5 shrink-0" />
          {t("cap.recipients.confirmLead")}
        </p>
        <ul className="mt-2 space-y-1 ps-6 text-[0.8125rem] text-[var(--ink)]">
          {pending.map((email) => (
            <li key={email} dir="ltr" className="text-start">
              <bdi>{email}</bdi>
            </li>
          ))}
        </ul>
        <p className="mt-2 text-[0.75rem] leading-5 text-[var(--ink-2)]">{t("cap.recipients.confirmNote")}</p>
        <Button size="sm" className="mt-3" onClick={onConfirm} disabled={busy !== null} icon={<CircleCheck size={14} />}>
          {busy === "confirm" ? t("cap.recipients.confirming") : t("cap.recipients.confirmCta")}
        </Button>
      </div>
    ) : null;

  const confirmedAt = data.confirmation?.confirmed_at;
  const confirmedBy = data.confirmation?.confirmed_by_name;

  return (
    <div className="space-y-4">
      {data.plan && !data.plan.delivery ? (
        <p className="rounded-xl bg-[var(--sunken)] p-3 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
          {t.rich("cap.recipients.notInPlan", { whatsapp: <bdi>WhatsApp</bdi> })}{" "}
          <Link href="/pricing" className="text-[var(--accent-brand)] underline">
            {t("cap.common.comparePlans")}
          </Link>
        </p>
      ) : null}
      {data.paused ? (
        <p className="rounded-xl bg-[var(--sunken)] p-3 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
          {t("cap.recipients.paused")}
        </p>
      ) : null}

      {highlightConfirm ? confirmCard : null}

      <div>
        <label htmlFor={selectId} className="mb-1.5 block text-[0.8125rem] font-medium text-[var(--ink-2)]">
          {t("cap.recipients.selectLabel")}
        </label>
        <select
          id={selectId}
          value={data.override ?? "default"}
          disabled={busy !== null}
          onChange={(e) => onMode(e.target.value)}
          className="field field-outline"
        >
          <option value="default">{t("cap.recipients.default", { mode: t(recipientModeKey(defaultMode)) })}</option>
          <option value="owner_only">{t("cap.recipients.mode.owner_only")}</option>
          <option value="owner_and_organiser">{t("cap.recipients.mode.owner_and_organiser")}</option>
          <option value="all_participants">{t("cap.recipients.mode.all_participants")}</option>
        </select>
      </div>

      {!highlightConfirm ? confirmCard : null}

      {confirmedAt && data.mode === "all_participants" ? (
        <p className="text-[0.75rem] text-[var(--muted)]">
          {confirmedBy
            ? t.rich("cap.recipients.confirmedAtBy", {
                when: <bdi>{formatDateTime(confirmedAt, t.locale)}</bdi>,
                name: <bdi>{confirmedBy}</bdi>,
              })
            : t.rich("cap.recipients.confirmedAt", { when: <bdi>{formatDateTime(confirmedAt, t.locale)}</bdi> })}
        </p>
      ) : null}

      <div>
        <h3 className="mb-1.5 text-[0.8125rem] font-medium text-[var(--ink-2)]">{t("cap.recipients.addresses")}</h3>
        {recipients.length === 0 ? (
          <p className="text-[0.8125rem] text-[var(--muted)]">{t("cap.recipients.noAddress")}</p>
        ) : (
          <ul className="divide-y divide-[var(--line)] overflow-hidden rounded-xl border border-[var(--line)]">
            {recipients.map((r) => {
              const status = r.status in STATUS_TONE ? r.status : "will_send";
              return (
                <li key={r.email} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3.5 py-2.5">
                  <Mail size={14} className="shrink-0 text-[var(--faint)]" />
                  <span className="min-w-0 flex-1 truncate text-[0.8125rem] text-[var(--ink)]" dir="ltr" style={{ textAlign: "start" }}>
                    <bdi>{r.email}</bdi>
                  </span>
                  <span className="text-[0.75rem] text-[var(--muted)]">{t(`cap.recipients.role.${r.role}` as TKey)}</span>
                  <Pill tone={STATUS_TONE[status]}>{t(`cap.recipients.status.${status}` as TKey)}</Pill>
                  {r.reason ? (
                    <span className="w-full ps-6 text-[0.75rem] text-[var(--muted)]">
                      {BLOCK_REASONS.has(r.reason) ? t(`cap.recipients.block.${r.reason}` as TKey) : r.reason}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {data.mode !== "owner_only" ? (
          <p className="mt-1.5 text-[0.75rem] text-[var(--muted)]">{t("cap.recipients.knownOnly")}</p>
        ) : null}
      </div>

      {data.session.status === "ready" && data.plan?.delivery ? (
        <Button size="sm" variant="secondary" onClick={onSend} disabled={busy !== null} icon={<Send size={14} />}>
          {busy === "send" ? t("cap.recipients.sending") : t("cap.recipients.sendCta")}
        </Button>
      ) : null}

      {data.deliveries && data.deliveries.length > 0 ? (
        <details className="rounded-xl border border-[var(--line)] p-3">
          <summary className="cursor-pointer text-[0.8125rem] font-medium text-[var(--ink-2)]">
            {t.rich("cap.recipients.history", { n: <bdi>{data.deliveries.length}</bdi> })}
          </summary>
          <ul className="mt-2 space-y-1.5">
            {data.deliveries.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[0.75rem]">
                {d.channel === "whatsapp" ? (
                  <Smartphone size={13} className="text-[var(--faint)]" aria-label="WhatsApp" />
                ) : (
                  <Mail size={13} className="text-[var(--faint)]" aria-label={t("cap.recipients.emailAria")} />
                )}
                <span dir="ltr">
                  <bdi>{d.recipient}</bdi>
                </span>
                <span className="font-medium text-[var(--ink)]">
                  {DELIVERY_STATUSES.has(d.status) ? t(`cap.recipients.delivery.${d.status}` as TKey) : d.status}
                </span>
                {d.error_code ? <span className="text-[var(--muted)]">· {deliveryErrorText(d.error_code, t)}</span> : null}
                <span className="ms-auto text-[var(--faint)]">
                  <bdi>{formatDateTime(d.created_at, t.locale)}</bdi>
                </span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

function describeError(err: unknown, fallback: string, t: Translator): string {
  if (!(err instanceof ApiError)) return fallback;
  if (err.code === "plan_required") return t("cap.recipients.errors.plan");
  if (err.code === "forbidden") return t("cap.recipients.errors.forbidden");
  if (err.meta.code === "not_ready") return t("cap.recipients.errors.notReady");
  if (err.meta.code === "no_summary") return t("cap.recipients.errors.noSummary");
  if (err.code === "rate_limited") return t("cap.common.tooManyRequests");
  return fallback;
}

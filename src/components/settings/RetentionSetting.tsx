"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { Clock } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { Spinner } from "@/components/ui/Spinner";
import { SettingsCard } from "@/components/settings/ui";
import { useT, type Translator } from "@/lib/i18n/client";
import { api, ApiError } from "@/lib/store";

/**
 * Automatic deletion of meeting media. NFR-047, §21.1, contract C11.
 *
 * A workspace admin chooses how long recordings are kept — 30, 90 or 365 days
 * after the meeting, or until someone deletes them. The nightly sweep deletes
 * the media files only; the transcript, summary, action items and comments of
 * every meeting stay. Shortening the period shows, before saving, how many
 * recordings the next sweep will delete — they cannot be recovered.
 *
 * Its own settings card, placed in the security tab after the reference's
 * cards. Server: GET/PUT /api/v1/privacy/retention.
 */

type Days = 30 | 90 | 365 | null;

interface Retention {
  media_retention_days: Days;
  can_edit: boolean;
  sessions_with_media: number;
  sessions_expiring: number;
}

const OPTIONS: { value: Days; key: "d30" | "d90" | "d365" | "never" }[] = [
  { value: 30, key: "d30" },
  { value: 90, key: "d90" },
  { value: 365, key: "d365" },
  { value: null, key: "never" },
];

const keyOf = (v: Days) => (v === null ? "never" : String(v));

function explain(t: Translator, err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === "forbidden") return t("plat.retention.errorForbidden");
    if (err.code === "rate_limited") return t("plat.retention.errorRateLimited");
    if (err.code === "unauthenticated") return t("plat.retention.errorUnauthenticated");
  }
  return t("plat.retention.errorGeneric");
}

export function RetentionSetting() {
  const t = useT();
  const [data, setData] = useState<Retention | null>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ value: Days; expiring: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const titleId = useId();
  const descId = useId();

  const load = useCallback(async () => {
    setPhase((p) => (p === "ready" ? p : "loading"));
    try {
      setData(await api<Retention>("/privacy/retention"));
      setPhase("ready");
      setError(null);
    } catch (err) {
      setError(explain(t, err));
      setPhase((p) => (p === "ready" ? p : "error"));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (value: Days) => {
    setBusy(true);
    setError(null);
    setSaved(null);
    try {
      await api("/privacy/retention", { method: "PUT", json: { media_retention_days: value } });
      setConfirm(null);
      setSaved(value === null ? t("plat.retention.savedNever") : t("plat.retention.savedDays", { days: value }));
      await load();
    } catch (err) {
      setError(explain(t, err));
    } finally {
      setBusy(false);
    }
  };

  const choose = async (value: Days) => {
    if (!data || value === data.media_retention_days || busy) return;
    setSaved(null);
    setError(null);
    const current = data.media_retention_days;
    const shortens = value !== null && (current === null || value < current);
    if (!shortens) {
      await save(value);
      return;
    }
    // Deleting sooner than before: say how many recordings go, then ask.
    setBusy(true);
    try {
      const preview = await api<Retention>(`/privacy/retention?preview_days=${value}`);
      setConfirm({ value, expiring: preview.sessions_expiring });
    } catch (err) {
      setError(explain(t, err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsCard
      icon={<Clock size={18} variant="Bold" />}
      title={t("plat.retention.title")}
      subtitle={t("plat.retention.description")}
      titleId={titleId}
      subtitleId={descId}
    >
      <div className="space-y-4 pt-4" aria-busy={phase === "loading" || busy}>
        {phase === "loading" ? (
          <div className="flex items-center gap-2 text-[0.8125rem] text-[var(--muted)]">
            <Spinner size={16} label={t("plat.retention.loadingLabel")} />
            {t("common.loading")}
          </div>
        ) : phase === "error" || !data ? (
          <div role="alert" className="space-y-2">
            <p className="text-[0.8125rem] text-[var(--color-danger)]">{error ?? t("plat.retention.notLoaded")}</p>
            <Button size="sm" variant="secondary" onClick={() => void load()}>
              {t("plat.common.tryAgain")}
            </Button>
          </div>
        ) : (
          <>
            <p className="text-[0.8125rem] text-[var(--ink-2)]">
              {data.sessions_with_media === 0
                ? t("plat.retention.noMedia")
                : t.rich("plat.retention.withMedia", {
                    n: <bdi>{data.sessions_with_media}</bdi>,
                    expiring:
                      data.media_retention_days !== null && data.sessions_expiring > 0
                        ? t.rich("plat.retention.expiring", { n: <bdi>{data.sessions_expiring}</bdi> })
                        : null,
                  })}
            </p>

            <fieldset
              aria-labelledby={titleId}
              aria-describedby={descId}
              disabled={!data.can_edit || busy}
              className="grid gap-2 sm:grid-cols-2"
            >
              {OPTIONS.map((option) => {
                const id = `${titleId}-${keyOf(option.value)}`;
                const checked = (confirm ? confirm.value : data.media_retention_days) === option.value;
                return (
                  <label
                    key={keyOf(option.value)}
                    htmlFor={id}
                    className={`flex cursor-pointer items-start gap-3 rounded-2xl border p-3.5 transition has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-70 ${
                      checked
                        ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)]"
                        : "border-[var(--line-strong)] bg-[var(--surface)] hover:border-[var(--color-brand-300)]"
                    }`}
                  >
                    <input
                      id={id}
                      type="radio"
                      name={`${titleId}-retention`}
                      className="mt-1 size-4 accent-[var(--color-brand-600)]"
                      checked={checked}
                      onChange={() => void choose(option.value)}
                    />
                    <span className="min-w-0">
                      <span className="block text-[0.875rem] font-bold text-[var(--ink)]">
                        {t(`plat.retention.options.${option.key}.title` as const)}
                      </span>
                      <span className="block text-[0.8125rem] leading-5 text-[var(--muted)]">
                        {t(`plat.retention.options.${option.key}.hint` as const)}
                      </span>
                    </span>
                  </label>
                );
              })}
            </fieldset>

            {!data.can_edit ? <p className="text-[0.8125rem] text-[var(--muted)]">{t("plat.retention.readOnly")}</p> : null}

            {confirm ? (
              <div
                role="alertdialog"
                aria-labelledby={`${titleId}-confirm`}
                className="rounded-2xl border border-[color-mix(in_oklab,var(--color-danger)_35%,transparent)] bg-[var(--color-danger-soft)] p-4"
              >
                <p id={`${titleId}-confirm`} className="text-[0.8125rem] leading-6 text-[var(--color-danger)]">
                  {confirm.expiring > 0
                    ? t.rich("plat.retention.confirmExpiring", {
                        n: <bdi>{confirm.expiring}</bdi>,
                        days: <bdi>{confirm.value}</bdi>,
                      })
                    : t.rich("plat.retention.confirmNone", { days: <bdi>{confirm.value}</bdi> })}
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button size="sm" variant="danger" disabled={busy} onClick={() => void save(confirm.value)}>
                    {busy ? t("common.saving") : t("plat.retention.confirmSave")}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirm(null)}>
                    {t("common.cancel")}
                  </Button>
                </div>
              </div>
            ) : null}

            <div aria-live="polite" className="min-h-5 text-[0.8125rem]">
              {saved ? <span className="text-[var(--color-ok)]">{saved}</span> : null}
              {error && phase === "ready" ? <span className="text-[var(--color-danger)]">{error}</span> : null}
            </div>
          </>
        )}
      </div>
    </SettingsCard>
  );
}

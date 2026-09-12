"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Spinner } from "@/components/ui/Spinner";
import { brand } from "@/lib/brand";
import { useT } from "@/lib/i18n/client";
import { api, ApiError } from "@/lib/store";

/**
 * /deliveries/unsubscribe?t=… — the in-body unsubscribe link. FR-DLV-013.
 *
 * Opening the page changes nothing; the button does. A mail scanner that
 * follows every link must not be able to unsubscribe anyone. Only summary
 * emails stop — the account, and everything else, is untouched. Reachable
 * signed out: it is opened from a mail client, so it follows the browser's
 * interface-language cookie (Hebrew when there is none).
 */
export default function UnsubscribePage() {
  return (
    <Suspense fallback={<Loading />}>
      <Unsubscribe />
    </Suspense>
  );
}

function Loading() {
  const t = useT();
  return (
    <Shell>
      <p role="status" className="flex items-center gap-2 text-[0.875rem] text-[var(--muted)]">
        <Spinner size={14} /> {t("cap.common.loading")}
      </p>
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main id="main" className="grid min-h-dvh place-items-center bg-[var(--page)] px-4 py-10">
      <div className="surface w-full max-w-md p-6 text-start">
        <p className="mb-4 text-[0.8125rem] font-bold text-[var(--muted)]">
          <bdi>{brand.name}</bdi>
        </p>
        {children}
      </div>
    </main>
  );
}

function Unsubscribe() {
  const t = useT();
  const token = useSearchParams().get("t");
  const [state, setState] = useState<"idle" | "working" | "done" | "error">("idle");
  const [scope, setScope] = useState<"owner" | "recipient" | "none">("none");
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    setState("working");
    setError(null);
    try {
      const res = await api<{ ok: boolean; scope: "owner" | "recipient" | "none" }>("/unsubscribe", {
        method: "POST",
        json: { t: token },
      });
      setScope(res.scope);
      setState("done");
    } catch (err) {
      setState("error");
      setError(
        err instanceof ApiError && err.code === "rate_limited"
          ? t("cap.common.tryAgainMinute")
          : err instanceof ApiError && err.code === "validation_failed"
            ? t("cap.unsubscribe.invalid")
            : t("cap.unsubscribe.failed"),
      );
    }
  }

  if (!token) {
    return (
      <Shell>
        <h1 className="text-[1.125rem] font-bold text-[var(--ink)]">{t("cap.unsubscribe.incompleteTitle")}</h1>
        <p className="mt-2 text-[0.875rem] leading-6 text-[var(--ink-2)]">
          {t.rich("cap.unsubscribe.incompleteBody", {
            link: (
              <Link href="/settings?tab=notifications" className="text-[var(--accent-brand)] underline">
                {t("cap.unsubscribe.settingsLink")}
              </Link>
            ),
          })}
        </p>
      </Shell>
    );
  }

  return (
    <Shell>
      <div aria-live="polite">
        {state === "done" ? (
          <>
            <h1 className="text-[1.125rem] font-bold text-[var(--ink)]">{t("cap.unsubscribe.doneTitle")}</h1>
            <p className="mt-2 text-[0.875rem] leading-6 text-[var(--ink-2)]">
              {scope === "owner"
                ? t("cap.unsubscribe.doneOwner")
                : scope === "recipient"
                  ? t("cap.unsubscribe.doneRecipient")
                  : t("cap.unsubscribe.doneNone")}
            </p>
            {scope === "owner" ? (
              <Link href="/settings?tab=notifications" className="mt-4 inline-block text-[0.875rem] text-[var(--accent-brand)] underline">
                {t("cap.unsubscribe.toSettings")}
              </Link>
            ) : null}
          </>
        ) : (
          <>
            <h1 className="text-[1.125rem] font-bold text-[var(--ink)]">{t("cap.unsubscribe.title")}</h1>
            <p className="mt-2 text-[0.875rem] leading-6 text-[var(--ink-2)]">{t("cap.unsubscribe.body")}</p>
            {error ? (
              <p role="alert" className="mt-3 text-[0.8125rem] text-[var(--color-danger)]">
                {error}
              </p>
            ) : null}
            <Button className="mt-5" onClick={() => void confirm()} disabled={state === "working"}>
              {state === "working" ? t("cap.unsubscribe.working") : t("cap.unsubscribe.cta")}
            </Button>
          </>
        )}
      </div>
    </Shell>
  );
}

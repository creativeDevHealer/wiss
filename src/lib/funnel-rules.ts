/**
 * The funnel's classification rules, pure so they are tested directly. [growth]
 */

/** Only the production site counts: previews and local machines never do. */
const PRODUCTION_HOSTS = new Set(["app.wiss.co.il", "wiss.co.il", "www.wiss.co.il"]);

export function isFunnelHost(host: string | null | undefined): boolean {
  return !!host && PRODUCTION_HOSTS.has(host.split(",")[0].trim().toLowerCase().replace(/:443$/, ""));
}

/** A comma-separated email list (ADMIN_EMAILS, TEST_ACCOUNT_EMAILS), normalised. */
export function parseEmailList(raw: string | null | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.includes("@"));
}

/**
 * Whether a funnel row belongs to a test: a provider test-mode event, or an
 * account the operators listed as theirs (ADMIN_EMAILS plus
 * TEST_ACCOUNT_EMAILS). Whole addresses only — no domain wildcards, so a
 * customer at a shared domain is never hidden.
 */
export function isTestRow(row: { livemode: boolean; email: string | null }, testEmails: readonly string[]): boolean {
  if (!row.livemode) return true;
  return !!row.email && testEmails.includes(row.email.trim().toLowerCase());
}

/**
 * How long after the webhook recorded a trial the browser may still report it
 * to Meta. The pixel stamps the event with the moment it fires, so anything
 * older would be a past trial dated today.
 */
export const TRIAL_REPORT_WINDOW_MS = 60 * 60 * 1000;

export interface TrialCandidate {
  occurredAt: Date;
  livemode: boolean;
  reported: boolean;
  backfilled: boolean;
  subscriptionStatus: string | null;
  trialEnd: Date | null;
}

/**
 * Whether a webhook-recorded trial may be reported as StartTrial now: live,
 * not yet reported, written by the webhook itself (never the migration's
 * backfill), recent, and the workspace still on that trial.
 */
export function isReportableTrial(t: TrialCandidate, now = Date.now()): boolean {
  const at = t.occurredAt.getTime();
  return (
    t.livemode &&
    !t.reported &&
    !t.backfilled &&
    t.subscriptionStatus === "trialing" &&
    !!t.trialEnd &&
    t.trialEnd.getTime() > now &&
    at <= now + 60_000 &&
    now - at <= TRIAL_REPORT_WINDOW_MS
  );
}

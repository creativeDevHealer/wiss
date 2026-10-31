/**
 * Finishing onboarding once the Pro trial is paid for. [activation]
 *
 * Completing onboarding is refused (402) until the server has the
 * subscription (lib/server/trial-activation.ts). The payment dialog reports
 * success the moment the provider confirms, which can be before the
 * subscription is mirrored: the provider read-back (POST /billing/sync) and
 * the webhook both run behind it. Finishing straight away could then fail
 * and leave a paying account on the paywall. So: read the subscription back
 * first, and on a 402 wait and read it back again, a few times.
 *
 * Pure (its I/O is passed in), so it is tested directly.
 */

/** Waits before each retry after a 402, in ms: about 17 s in all. */
export const PAID_FINISH_BACKOFF_MS = [1500, 3000, 5000, 8000] as const;

export interface FinishDeps {
  /** POST /billing/sync. Its failure is not fatal: the webhook may still land. */
  sync: () => Promise<unknown>;
  /** POST /onboarding (and the rest of the hand-off). */
  complete: () => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  backoff?: readonly number[];
}

function isPaymentRequired(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as { status?: unknown }).status === 402;
}

export async function finishAfterPayment(deps: FinishDeps): Promise<void> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const backoff = deps.backoff ?? PAID_FINISH_BACKOFF_MS;
  await deps.sync().catch(() => {});
  for (let attempt = 0; ; attempt++) {
    try {
      await deps.complete();
      return;
    } catch (err) {
      if (!isPaymentRequired(err) || attempt >= backoff.length) throw err;
      await sleep(backoff[attempt]);
      await deps.sync().catch(() => {});
    }
  }
}

/**
 * The server's own rule (requireTrialActivation): a running trial or a paid
 * period. An account that already has one has nothing left to pay on the
 * paywall, so onboarding finishes instead of offering checkout again.
 */
export function hasLiveTrialOrPlan(
  sub: { status?: string | null; trial_end?: string | null; current_period_end?: string | null } | null | undefined,
  now = Date.now(),
): boolean {
  if (!sub) return false;
  if (sub.status === "trialing") return !!sub.trial_end && Date.parse(sub.trial_end) > now;
  if (sub.status === "active") return !!sub.current_period_end && Date.parse(sub.current_period_end) > now;
  return false;
}

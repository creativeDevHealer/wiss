import { api } from "./store";
import { isConfirmedTrial, marketingAllowed, trackMarketing } from "./marketing";

/**
 * Reports a started trial to the Meta pixel (consent permitting), once.
 *
 * The trial is the one the payment webhook recorded (funnel trial_activated,
 * offered by /me as `trial_event`): its id rides as Meta's event id, and the
 * server is told once the pixel loaded, so another device or a cleared
 * browser never reports it again. Before the funnel migration runs, /me
 * omits the field and the previous subscription check stands in.
 */
export async function reportStartTrial(userId: string): Promise<void> {
  if (!marketingAllowed()) return;
  const me = await api<{ trial_event?: string | null }>("/me").catch(() => null);
  if (!me) return;
  if (me.trial_event === undefined) {
    const r = await api<{ subscription: { status: string; trial_end: string | null } | null }>("/billing/subscription").catch(
      () => null,
    );
    if (r && isConfirmedTrial(r.subscription)) trackMarketing("StartTrial", "/onboarding", `${userId}:${r.subscription!.trial_end}`);
    return;
  }
  const id = me.trial_event;
  if (!id) return;
  trackMarketing("StartTrial", "/onboarding", id, {
    eventId: id,
    onSent: () => void api("/funnel/meta-reported", { method: "POST", json: { id } }).catch(() => {}),
  });
}

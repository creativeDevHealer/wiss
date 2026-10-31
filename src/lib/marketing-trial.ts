import { api } from "./store";
import { marketingAllowed, trackMarketing } from "./marketing";

/**
 * Reports a started trial to the Meta pixel (consent permitting), once.
 *
 * The trial is the one the payment webhook recorded (funnel trial_activated,
 * offered by /me as `trial_event`): its id rides as Meta's event id, and the
 * server is told once the pixel loaded, so another device or a cleared
 * browser never reports it again. The server offers it only while it is
 * fresh and still a running trial (isReportableTrial). Before the funnel
 * migration runs, /me omits the field and nothing is reported: a running
 * subscription alone cannot tell a new trial from an old one.
 */
export async function reportStartTrial(): Promise<void> {
  if (!marketingAllowed()) return;
  const me = await api<{ trial_event?: string | null }>("/me").catch(() => null);
  const id = me?.trial_event;
  if (!id) return;
  trackMarketing("StartTrial", "/onboarding", id, {
    eventId: id,
    onSent: () => void api("/funnel/meta-reported", { method: "POST", json: { id } }).catch(() => {}),
  });
}

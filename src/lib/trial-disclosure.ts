/** Terms actually rendered on the offer page before opening the payment dialog. */
export interface TrialDisclosure {
  plan_code: string;
  interval: "annual" | "monthly";
  mode: "new" | "change";
  blocked: string | null;
  per_month_agorot: number | null;
  period_charge_agorot: number | null;
  charge_today_agorot: number | null;
  first_charge_agorot: number | null;
  first_charge_at: string;
  trial_days: number | null;
  trial_end: string | null;
}

function billingDay(value: string) {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem" }).format(date)
    : null;
}

export function isTrialDisclosure(q: TrialDisclosure | null | undefined): q is TrialDisclosure {
  return !!q && q.mode === "new" && !q.blocked && !!q.trial_end &&
    q.charge_today_agorot === 0 && (q.trial_days ?? 0) > 0 &&
    (q.per_month_agorot ?? 0) > 0 && (q.period_charge_agorot ?? 0) > 0 &&
    q.first_charge_agorot === q.period_charge_agorot && !!billingDay(q.first_charge_at);
}

/** Only matching terms may shorten the payment dialog: its price summary and secondary details are then not repeated. */
export function matchesTrialDisclosure(shown: TrialDisclosure | undefined, current: TrialDisclosure): boolean {
  if (!isTrialDisclosure(shown) || !isTrialDisclosure(current)) return false;
  return shown.plan_code === current.plan_code && shown.interval === current.interval &&
    shown.per_month_agorot === current.per_month_agorot &&
    shown.period_charge_agorot === current.period_charge_agorot &&
    shown.first_charge_agorot === current.first_charge_agorot &&
    shown.trial_days === current.trial_days &&
    billingDay(shown.first_charge_at) === billingDay(current.first_charge_at);
}

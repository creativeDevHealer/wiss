/**
 * The veteran-vs-new rule for the signup event. [growth]
 *
 * recordSignupEvent (lib/server/growth/events.ts) runs on EVERY sign-in that
 * passes through the register/callback handlers, because that is where a new
 * account is provisioned — but a veteran signing in through the same Google
 * callback after launch must not enter today's cohort. The rule: the event
 * is written only while the account itself is newly created, and it is dated
 * to the account's created_at, so the cohort the admin builds from
 * users.created_at and this event can never disagree.
 *
 * Pure and dependency-free so the rule is unit-testable.
 */

/**
 * How recently an account must have been created for this sign-in to count
 * as its signup. An hour absorbs a slow email-confirmation hop; a veteran
 * returning after launch day stays out entirely.
 */
export const NEW_ACCOUNT_WINDOW_MS = 60 * 60 * 1000;

/** The minute of negative tolerance absorbs clock skew between pods. */
export function accountIsNew(createdAt: Date, now: Date = new Date()): boolean {
  const age = now.getTime() - createdAt.getTime();
  return age >= -60_000 && age <= NEW_ACCOUNT_WINDOW_MS;
}

/**
 * The onboarding step lists, shared by the page and the server.
 *
 * A signed-in account walks MEMBER_STEPS, ending on the Pro trial (the
 * paywall). A visitor without an account walks GUEST_STEPS: the same
 * questions in the same order, with the sign-up step where the paywall would
 * be — nothing before it needs an account. Once signed up, the visitor's
 * answers are adopted onto the new account and it resumes at the paywall.
 *
 * GUEST_STEPS up to "about" is a prefix of MEMBER_STEPS, so a guest index
 * below the sign-up step is also the member index of the same question.
 */
export const MEMBER_STEPS = ["name", "defaults", "role", "connect", "delivery", "source", "about", "trial"] as const;
export const GUEST_STEPS = ["name", "defaults", "role", "connect", "delivery", "source", "about", "signup"] as const;

export type MemberStep = (typeof MEMBER_STEPS)[number];
export type GuestStep = (typeof GUEST_STEPS)[number];

/** onboarding_state.step (1-based) that lands a member on the paywall. */
export const ONBOARDING_TRIAL_STEP = MEMBER_STEPS.indexOf("trial") + 1;

/** The member step (1-based, for onboarding_state) a guest draft resumes at. */
export function memberStepForGuestIndex(guestIndex: number): number {
  const clamped = Math.min(Math.max(Math.trunc(guestIndex) || 0, 0), GUEST_STEPS.length - 1);
  return GUEST_STEPS[clamped] === "signup" ? ONBOARDING_TRIAL_STEP : clamped + 1;
}

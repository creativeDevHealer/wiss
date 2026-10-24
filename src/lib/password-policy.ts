/**
 * The one password rule, shared by every place that sets a password:
 * registration, the reset link and the change form, client and server alike.
 *
 * Six characters — the identity provider's own minimum (Supabase), so the
 * product never promises a password the provider would refuse, nor refuses
 * one the provider would take.
 */
export const MIN_PASSWORD_LENGTH = 6;

export function passwordLongEnough(password: string): boolean {
  return password.length >= MIN_PASSWORD_LENGTH;
}

/** Preserve the provider's reason instead of labelling every refusal too short. */
export function passwordFailureCode(error: { code?: string; reasons?: readonly string[] }): string {
  if (error.reasons?.includes("pwned")) return "password_compromised";
  if (error.reasons?.includes("min_length")) return "password_too_short";
  return "password_weak";
}

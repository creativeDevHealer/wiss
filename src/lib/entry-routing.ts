/**
 * Where a new visitor starts. Pure, so the middleware's rule is testable.
 *
 * Onboarding comes before sign-up: the questions are asked of a visitor
 * without an account, and the account is created at the end, just before the
 * paywall. Every "Sign up" link (the landing page's CTAs, the login page's
 * "create an account") points at /register, so a signed-out visit there
 * without a destination is sent to /onboarding, keeping its query (language,
 * campaign labels). A /register that carries a destination — an invitation,
 * a delivery confirmation — is a sign-up for that purpose and stays.
 */
export function registerEntryRedirect(pathname: string, search: URLSearchParams, signedIn: boolean): string | null {
  if (signedIn || pathname !== "/register") return null;
  if (search.has("next") || search.has("invite")) return null;
  const query = search.toString();
  return query ? `/onboarding?${query}` : "/onboarding";
}

/** Pages a signed-out visitor may use that a signed-in one also uses (with MFA enforced). */
export const GUEST_OK_ROUTES = ["/onboarding"] as const;

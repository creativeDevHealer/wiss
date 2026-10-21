/**
 * Platform-admin access. [admin]
 *
 * Wiss has no platform-staff concept in the database (the only "admin" is the
 * per-workspace membership role), so the operator dashboard is gated by an
 * explicit allowlist of account emails, set server-side in ADMIN_EMAILS.
 *
 * The rules, chosen to fail closed:
 *   - An empty or missing allowlist denies everyone.
 *   - Comparison is case-insensitive on the whole address. No domain wildcards:
 *     each admin is named in full.
 *   - The allowlist grants nothing inside the product. It only opens the
 *     read-only dashboard, which runs on the service pool; the member role and
 *     RLS are untouched.
 *
 * Kept free of "server-only" so the unit tests can import it directly; nothing
 * here touches the environment or the database.
 */

/** Parses the raw ADMIN_EMAILS value into a normalised list. */
export function parseAdminEmails(raw: string | undefined | null): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.includes("@"));
}

/** Whether `email` is on the allowlist. An empty list allows nobody. */
export function adminEmailAllowed(email: string | undefined | null, allowlist: readonly string[]): boolean {
  if (!email || allowlist.length === 0) return false;
  return allowlist.includes(email.trim().toLowerCase());
}

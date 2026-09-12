import "server-only";

import { cookies } from "next/headers";
import { createServerClient } from "@supabase/ssr";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { env } from "./env";
import { problem } from "./problem";

/**
 * Supabase Auth clients. §5.2
 *
 * The division of labour, which is the whole point of delegating here:
 *
 *   Supabase owns   accounts, password hashing, OAuth with every provider,
 *                   email confirmation and reset, session cookies and their
 *                   refresh. All of it code this project no longer maintains.
 *   This app owns   workspaces, memberships, roles, quota, and every row-level
 *                   security policy. A Supabase user is only an assertion of
 *                   *who is calling*; what they may read is still decided by
 *                   `set_config('app.user_id', ...)` and the policies in 0007.
 *
 * That boundary is why the migration touched no policy: `withUser` takes an
 * app.users id, and this module's job ends the moment it can produce one.
 */

/** True when both halves of the public credential pair are present. */
export function authConfigured(): boolean {
  return !!env.supabaseUrlOrNull && !!env.supabaseAnonKey;
}

function credentials(): { url: string; anonKey: string } {
  if (!env.supabaseUrlOrNull || !env.supabaseAnonKey) {
    throw problem.notConfigured("Supabase Auth (NEXT_PUBLIC_SUPABASE_URL, publishable key)");
  }
  return { url: env.supabaseUrlOrNull, anonKey: env.supabaseAnonKey };
}

/**
 * A client bound to the request's cookie jar.
 *
 * Supabase writes rotated session cookies through `setAll`. In a Server
 * Component Next.js forbids that, and the library's documented guidance is to
 * swallow the error there: the middleware refreshes the session on the next
 * navigation, so the request still succeeds with the token it already had.
 */
export async function supabaseServer(): Promise<SupabaseClient> {
  const { url, anonKey } = credentials();
  const jar = await cookies();

  return createServerClient(url, anonKey, {
    cookies: {
      getAll() {
        return jar.getAll();
      },
      setAll(toSet) {
        try {
          for (const { name, value, options } of toSet) jar.set(name, value, options);
        } catch {
          /* read-only context; the middleware owns refresh. */
        }
      },
    },
  });
}

/**
 * Service-role client. Bypasses RLS on Supabase's own schemas and can act on
 * accounts directly — creating confirmed users, deleting them, reading the
 * admin user list.
 *
 * Never reachable from a request path. It exists for the test harness and for
 * account deletion (§21), which must remove the Supabase user as well as the
 * app rows.
 */
export function supabaseAdmin(): SupabaseClient {
  const { url } = credentials();
  return createClient(url, env.supabaseServiceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

/** Whether the service-role key is present, without throwing if it is not. */
export function adminConfigured(): boolean {
  return authConfigured() && !!process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
}

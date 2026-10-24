import { NextResponse, type NextRequest } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { isLocale, LOCALE_COOKIE } from "@/lib/i18n/config";
import { GUEST_OK_ROUTES, registerEntryRedirect } from "@/lib/entry-routing";

/**
 * Route guard and session refresh. §5, §18
 *
 * Three jobs, and it is worth being precise about which is which.
 *
 * 1. **Refresh.** Supabase access tokens are short-lived. Verifying the claims
 *    here lets the library rotate an expiring token and write the new cookies
 *    onto the response, which is the one place in a Next.js app that can
 *    reliably do it — a Server Component cannot set cookies.
 *
 * 2. **Redirects.** Keeping a signed-out visitor off an application shell that
 *    would immediately 401 on every fetch, a signed-in one off the auth pages
 *    and the landing page, and an account with a second factor at /mfa until
 *    it has used it (§20).
 *
 * 3. **Onboarding first** (FR-ONB-001). An account that has not finished
 *    onboarding is sent there from every application route, so typing
 *    /dashboard no longer skips it. The API marks a finished account's browser
 *    with the `wiss_onb` cookie (api/auth.ts), whose value is the Supabase
 *    account id — a second account on the same browser is not waved through by
 *    the first one's. A browser that lacks it (a new device) takes one hop via
 *    /onboarding, where /me sets it and the page sends them on.
 *
 * **Authorization is still not enforced here.** It is enforced by row-level
 * security in the database (§5.2) and by `requirePrincipal` on every route
 * handler. The onboarding cookie in particular is a routing hint: forging it
 * skips a questionnaire and nothing else.
 */

/** The application. Signed-in only, and only after onboarding. */
const APP = ["/dashboard", "/meetings", "/tasks", "/checkout", "/record", "/upload", "/assistant", "/settings", "/live"];

/**
 * Signed-in only. Everything else — marketing, legal, auth, and the
 * unsubscribe landing (/deliveries/unsubscribe), which must work signed out —
 * stays public. Confirming a delivery from an email link needs a sign-in but
 * not a finished onboarding, so it is protected without being "the app".
 */
// /onboarding is NOT here: a visitor answers its questions before signing up
// (entry-routing.ts). Signed in, it still gets the MFA gate below.
const PROTECTED = [...APP, "/deliveries/confirm", "/admin"];

/** Signed-in visitors have no business on these. */
const AUTH_ONLY = ["/login", "/register", "/reset"];

/** Same literal as ONBOARDED_COOKIE in src/lib/server/api/auth.ts. */
const ONBOARDED_COOKIE = "wiss_onb";

const under = (pathname: string, roots: string[]) => roots.some((p) => pathname === p || pathname.startsWith(`${p}/`));

/**
 * `?lang=en|he` picks the interface language for this browser. The marketing
 * site (wiss.co.il) is another origin and cannot set the app's cookie, so its
 * English "Sign up" links carry the choice here; a signed-out visitor then sees
 * the auth pages in it, and the account created next starts in it (auth.ts).
 * Set on the request too, so this very render uses it.
 */
export async function middleware(request: NextRequest) {
  const lang = request.nextUrl.searchParams.get("lang");
  if (!isLocale(lang)) return guard(request);
  request.cookies.set(LOCALE_COOKIE, lang);
  const response = await guard(request);
  response.cookies.set(LOCALE_COOKIE, lang, {
    path: "/",
    sameSite: "lax",
    secure: request.nextUrl.protocol === "https:",
    maxAge: 365 * 24 * 3600,
  });
  return response;
}

async function guard(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  const hostname = (request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? request.nextUrl.host)
    .split(":")[0].toLowerCase();
  if (hostname === "wiss.co.il" || hostname === "www.wiss.co.il") {
    if (pathname === "/") {
      const landing = request.nextUrl.clone();
      landing.pathname = "/welcome";
      return NextResponse.rewrite(landing);
    }
    // Keep sign-in, OAuth, legal pages and the product on their existing origin.
    if (!pathname.startsWith("/landing/") && pathname !== "/welcome" && !pathname.includes(".")) {
      return NextResponse.redirect(new URL(`${pathname}${search}`, "https://app.wiss.co.il"));
    }
  }

  // Carries forward any cookies Supabase rotates below.
  let response = NextResponse.next({ request });

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  // Unconfigured: no session can exist, so every visitor is signed out. Guard
  // on that rather than throwing — an unconfigured deployment should show the
  // landing and login pages, not a 500 on every route.
  let signedIn = false;
  let sub: string | null = null;
  let mfaPending = false;
  const isProtected = under(pathname, PROTECTED);

  if (url && key) {
    const supabase = createServerClient(url, key, {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(toSet) {
          for (const { name, value } of toSet) request.cookies.set(name, value);
          response = NextResponse.next({ request });
          for (const { name, value, options } of toSet) response.cookies.set(name, value, options);
        },
      },
    });

    // getClaims, not getSession: getSession trusts the cookie without checking
    // it, which is no check at all. getClaims verifies the token's signature
    // locally against the project's key — no round trip to Supabase on every
    // navigation. It cannot see a server-side sign-out; that matters for
    // writes, which re-check with Supabase (auth.ts), not for a redirect.
    const { data } = await supabase.auth.getClaims();
    signedIn = !!data?.claims;
    sub = typeof data?.claims?.sub === "string" ? data.claims.sub : null;

    // §20: an account with a second factor is signed in only once it has used
    // it. Local, like getClaims. The API holds the same line on every call
    // (requirePrincipal); this is the page half.
    if (signedIn && (isProtected || pathname === "/" || under(pathname, [...GUEST_OK_ROUTES]))) {
      const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
      mfaPending = aal?.nextLevel === "aal2" && aal.currentLevel !== "aal2";
    }
  }

  const redirectTo = (pathnameTo: string, params: Record<string, string> = {}) => {
    const target = request.nextUrl.clone();
    target.pathname = pathnameTo;
    target.search = "";
    for (const [k, v] of Object.entries(params)) target.searchParams.set(k, v);
    const redirect = NextResponse.redirect(target);
    // Keep any cookies getClaims just rotated; a bare redirect would drop them.
    for (const cookie of response.cookies.getAll()) redirect.cookies.set(cookie);
    return redirect;
  };

  if ((isProtected || pathname === "/" || under(pathname, [...GUEST_OK_ROUTES])) && signedIn && mfaPending) {
    return redirectTo("/mfa", { next: pathname === "/" ? "/dashboard" : `${pathname}${search}` });
  }

  if (isProtected && !signedIn) {
    // Round-trip the destination so signing in lands where they were going.
    return redirectTo("/login", { next: `${pathname}${search}` });
  }

  // The landing page is for people who are not signed in (§14).
  if (pathname === "/" && signedIn) return redirectTo("/dashboard");

  // The app subdomain (app.wiss.co.il) has no landing page: marketing lives on
  // the bare domain, so a signed-out visitor goes straight to sign-in. Matched
  // on the "app." prefix rather than APP_URL so localhost and the vercel.app
  // address keep the landing page; app.localhost:3000 exercises this locally.
  // Read from the Host header: `next dev` builds nextUrl from its own hostname.
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? request.nextUrl.host;
  if (pathname === "/" && host.startsWith("app.")) return redirectTo("/login");

  if (under(pathname, APP) && signedIn && request.cookies.get(ONBOARDED_COOKIE)?.value !== sub) {
    return redirectTo("/onboarding", { next: `${pathname}${search}` });
  }

  if (AUTH_ONLY.includes(pathname) && signedIn) return redirectTo("/dashboard");

  // Onboarding before sign-up (entry-routing.ts): a plain "Sign up" starts
  // with the questions; the account is created at their end.
  const entry = registerEntryRedirect(pathname, request.nextUrl.searchParams, signedIn);
  if (entry) {
    const target = request.nextUrl.clone();
    const [path, query = ""] = entry.split("?");
    target.pathname = path;
    target.search = query ? `?${query}` : "";
    const redirect = NextResponse.redirect(target);
    for (const cookie of response.cookies.getAll()) redirect.cookies.set(cookie);
    return redirect;
  }

  return response;
}

export const config = {
  /**
   * Everything except the API, Next's own assets and static files.
   *
   * The API is excluded on purpose: its routes answer 401 with RFC 9457 problem
   * details, which a client can act on. Redirecting an XHR to an HTML login
   * page instead would turn every expired session into an unexplained parse
   * error. It also keeps /api/v1/auth/callback — which must set the session
   * cookies itself — out of this file's refresh path.
   */
  matcher: ["/((?!api|_next/static|_next/image|favicon.ico|brand|bg|fonts|onboarding/).*)"],
};

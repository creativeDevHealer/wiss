import type { NextConfig } from "next";

/**
 * Security headers. §20.2
 *
 * The content security policy admits this origin and the Supabase project —
 * auth, storage and signed media — and nothing else.
 *
 * One allowance remains, and it is a documented trade-off rather than an
 * oversight: 'unsafe-inline' for scripts. Next.js inlines its bootstrap and
 * flight data into every page, and the theme is applied by an inline script
 * before first paint so the page never flashes. The strict alternative is a
 * per-request nonce — middleware generates it, sends
 * `script-src 'self' 'nonce-…' 'strict-dynamic'`, and Next stamps it onto its
 * own scripts. The cost is that no page can be statically rendered any more:
 * a nonce baked into a cached page is a nonce every visitor shares, which is no
 * nonce at all. src/middleware.ts belongs to the account area; the change is
 * written up there as a request, and whether to accept per-request rendering
 * of the public pages for it is a decision for whoever owns performance.
 *
 * Until then the policy still blocks every script from anywhere but this
 * origin and Stripe's, plus plugins, framing, <base> injection and cross-origin
 * form posts — the injections 'unsafe-inline' does not re-open. Stripe is the
 * one third party: its script and frames carry the card fields and the Apple
 * Pay / Google Pay buttons inside the site's own payment form (Stripe Elements),
 * so card data is entered in Stripe's frames and never in this page. 'unsafe-eval' and ws: are
 * admitted in development only, for hot reload.
 *
 * HSTS is sent only in production, where the site is served over HTTPS; on
 * localhost it would pin nothing useful and can strand other local projects.
 */
const dev = process.env.NODE_ENV !== "production";
const supabase = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").replace(/\/$/, "");
const supabaseWs = supabase.replace(/^https:/, "wss:");
const STRIPE_SCRIPT = "https://js.stripe.com https://*.js.stripe.com";

const csp = [
  "default-src 'self'",
  // Stripe.js's list, plus its checkout origin for the hosted-page fallback.
  `script-src 'self' 'unsafe-inline' ${STRIPE_SCRIPT} https://checkout.stripe.com${dev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  // Google profile pictures arrive as avatar URLs after Google sign-in.
  `img-src 'self' https://www.facebook.com/tr data: blob: ${supabase} https://*.googleusercontent.com https://*.stripe.com`,
  "font-src 'self' data:",
  `media-src 'self' blob: ${supabase}`,
  `connect-src 'self' ${supabase} ${supabaseWs} https://api.stripe.com https://checkout.stripe.com${dev ? " ws: wss:" : ""}`,
  // Stripe Elements' frames (card fields, wallet buttons), and the bank's 3-D
  // Secure step (hooks.stripe.com).
  `frame-src 'self' ${STRIPE_SCRIPT} https://checkout.stripe.com https://hooks.stripe.com`,
  // The recorder's audio worklet and any blob-backed worker.
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  // No framing at all — the app has no reason to be embedded, and clickjacking
  // a "delete account" button is the reason not to be.
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
  ...(dev ? [] : ["upgrade-insecure-requests"]),
]
  .join("; ")
  .replace(/\s+/g, " ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-Frame-Options", value: "DENY" },
  // No other window keeps a handle on this one, which closes cross-window
  // leaks such as tabnabbing. Popups this page opens keep theirs: a wallet in
  // the payment form (Google Pay outside Chrome) finishes in a popup that
  // reports back to the form, and "same-origin" severs a popup from its opener.
  { key: "Cross-Origin-Opener-Policy", value: "same-origin-allow-popups" },
  // The microphone and screen capture are what /record needs; payment lets
  // the payment form offer Apple Pay and Google Pay — in Stripe's frames on
  // any of Stripe.js's origins, as frame-src allows. Nothing else.
  {
    key: "Permissions-Policy",
    value:
      'camera=(), geolocation=(), payment=(self "https://js.stripe.com" "https://*.js.stripe.com" "https://checkout.stripe.com"), microphone=(self), display-capture=(self)',
  },
  ...(dev ? [] : [{ key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" }]),
];

/**
 * The embed (/embed/[token], FR-MTG-005) is the one page meant to be framed:
 * a shared meeting placed in someone else's site, by a link its owner turned
 * on. It keeps every other header, with frame-ancestors opened to any origin
 * and no X-Frame-Options (which can only deny or name one origin). It shows a
 * read-only meeting and has nothing to click that acts on an account, so the
 * clickjacking reason for "none" does not apply to it. Every other route keeps
 * "none" — /embed/* is excluded from the general rule rather than overridden,
 * so the two can never both apply.
 */
const EMBED_SOURCE = "/embed/:path+";
const NOT_EMBED_SOURCE = "/:path((?!embed/).*)";
const embedHeaders = securityHeaders
  .filter((h) => h.key !== "X-Frame-Options")
  .map((h) =>
    h.key === "Content-Security-Policy" ? { ...h, value: h.value.replace("frame-ancestors 'none'", "frame-ancestors *") } : h,
  );

/** The Linux x64 ffmpeg/ffprobe builds a serverless function needs (see below). */
const MEDIA_BINARIES = [
  "./node_modules/ffmpeg-static/ffmpeg",
  "./node_modules/ffprobe-static/bin/linux/x64/ffprobe",
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  images: { qualities: [75, 90] },
  poweredByHeader: false,
  // The floating dev badge sits on top of the RTL layout in the bottom-start
  // corner and gets in the way of visual review.
  devIndicators: false,
  agentRules: false,
  // Native binaries and parsers that must be required at runtime from
  // node_modules rather than bundled: ffmpeg/ffprobe ship platform binaries
  // resolved by path (lib/server/media.ts), and the document parsers load
  // their own workers and data files.
  serverExternalPackages: ["ffmpeg-static", "ffprobe-static", "unpdf", "mammoth"],
  // Serverless deploys (Vercel) ship each function with only the files it
  // traces, and the ffmpeg/ffprobe binaries are resolved by path at runtime,
  // so tracing cannot see them. They are listed for the routes that reach
  // media.ts — the job runner (every worker), health (transcoder check) and the
  // browser live preview. Only the Linux x64 builds: the others would push a
  // function past the platform's size limit.
  outputFileTracingIncludes: {
    "/api/v1/jobs/run": MEDIA_BINARIES,
    "/api/v1/health": MEDIA_BINARIES,
    "/api/v1/sessions/[id]/live": MEDIA_BINARIES,
  },
  outputFileTracingExcludes: {
    "*": ["./node_modules/ffprobe-static/bin/darwin/**", "./node_modules/ffprobe-static/bin/win32/**"],
  },
  async headers() {
    return [
      { source: NOT_EMBED_SOURCE, headers: securityHeaders },
      { source: EMBED_SOURCE, headers: embedHeaders },
      // The site's typeface, loaded by Stripe's card-field frames (another
      // origin) so the payment form reads in it. A font file only.
      { source: "/fonts/:file*", headers: [{ key: "Access-Control-Allow-Origin", value: "*" }] },
    ];
  },
};

export default nextConfig;

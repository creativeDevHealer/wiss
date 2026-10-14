import "server-only";
import { env } from "./env";
import { log } from "./log";
import { problem, ProblemError } from "./problem";

/**
 * The Stripe REST API, form-encoded as Stripe expects. ADR-07, FR-BIL-014.
 *
 * Only adapters/psp.ts calls this: everything else talks to the processor
 * through the PaymentProvider interface, so a second processor is a second
 * adapter rather than a search-and-replace.
 *
 * Card data never passes through here — only ids, amounts and the URLs of the
 * provider's own hosted pages. Every mutating call can carry an idempotency
 * key, so a retried request cannot charge, cancel or refund twice. Requests pin
 * the API version (STRIPE_API_VERSION) so response shapes cannot change under
 * the code when the account's default version moves.
 */

/**
 * A refusal from the provider, rendered as a 409 problem whose detail is our
 * sentence — never the provider's own message, which is untranslated English
 * and names the vendor (§16.1). The provider's machine codes ride in `meta` for
 * the client to branch on and for the operator reading a log.
 */
export class PspError extends ProblemError {
  readonly httpStatus: number;
  readonly pspType: string | null;
  readonly pspCode: string | null;
  readonly declineCode: string | null;

  constructor(httpStatus: number, pspType: string | null, pspCode: string | null, declineCode: string | null) {
    super(
      "conflict",
      pspType === "card_error"
        ? "The card was declined by the payment provider."
        : httpStatus === 0
          ? "The payment provider could not be reached."
          : "The payment provider refused the request.",
      {
        code: pspType === "card_error" ? "card_declined" : httpStatus === 0 ? "psp_unreachable" : "psp_refused",
        psp_code: pspCode,
        decline_code: declineCode,
      },
    );
    this.name = "PspError";
    this.httpStatus = httpStatus;
    this.pspType = pspType;
    this.pspCode = pspCode;
    this.declineCode = declineCode;
  }

  /** The card itself was refused — retrying the same card will not help. */
  get isCardError(): boolean {
    return this.pspType === "card_error";
  }

  /** Worth retrying later: the provider was unreachable or had a fault of its own. */
  get isTransient(): boolean {
    return this.httpStatus === 0 || this.httpStatus === 429 || this.httpStatus >= 500;
  }
}

/**
 * Every call is bounded, body included. A hung connection would otherwise hold
 * a checkout request, or a billing worker, until the platform killed it.
 */
const TIMEOUT_MS = 20_000;

export async function stripe<T>(
  path: string,
  opts: {
    method?: "GET" | "POST" | "DELETE";
    form?: Record<string, string>;
    idempotencyKey?: string;
    /**
     * This request's own Stripe-Version, for the one call that needs a newer
     * version than the pin (adapters/psp.ts says which and why). Everything
     * else stays on STRIPE_API_VERSION.
     */
    apiVersion?: string;
  } = {},
): Promise<T> {
  if (!env.pspSecretKey) throw problem.notConfigured("Billing (STRIPE_SECRET_KEY)");
  const method = opts.method ?? (opts.form ? "POST" : "GET");
  const endpoint = path.replace(/^\//, "").split("?")[0];

  let res: Response;
  let raw: string;
  try {
    res = await fetch(`https://api.stripe.com/v1/${path.replace(/^\//, "")}`, {
      method,
      headers: {
        authorization: `Bearer ${env.pspSecretKey}`,
        "stripe-version": opts.apiVersion ?? env.stripeApiVersion,
        ...(opts.form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
        ...(opts.idempotencyKey ? { "idempotency-key": opts.idempotencyKey } : {}),
      },
      body: opts.form ? new URLSearchParams(opts.form) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    raw = await res.text();
  } catch (err) {
    // Unreachable, reset, or past the timeout (a TimeoutError): transient, and
    // safe to retry — every mutating call carries an idempotency key.
    log.warn("stripe request did not complete", {
      method,
      endpoint,
      timed_out: err instanceof Error && err.name === "TimeoutError",
    });
    throw new PspError(0, "api_connection_error", null, null);
  }

  type Body = T & { error?: { type?: string; code?: string; decline_code?: string } };
  let json: Body | null = null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object") json = parsed as Body;
  } catch {
    /* not JSON: handled below */
  }
  if (!res.ok) {
    throw new PspError(
      res.status,
      json?.error?.type ?? null,
      json?.error?.code ?? null,
      json?.error?.decline_code ?? null,
    );
  }
  if (!json) {
    // A success status without a Stripe object — a proxy's maintenance page, a
    // truncated body. Never resolved as an empty object: a checkout "created"
    // with no url is a silent failure on the pay button.
    log.warn("stripe answered a success status with no JSON object", { method, endpoint, status: res.status });
    throw new PspError(0, "api_connection_error", null, null);
  }
  return json;
}

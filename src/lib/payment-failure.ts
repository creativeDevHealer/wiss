/**
 * What a payment-form failure may say, and nothing more. [billing]
 *
 * A Stripe error's message (and any serialised error object) can carry the
 * checkout's client secret, an email address or card details, so neither is
 * ever logged or rendered. The diagnosis is the STAGE that failed plus the
 * provider's enumerated code/type — short identifiers from closed sets,
 * filtered here by shape so nothing free-text slips through.
 *
 * Pure and dependency-free, shared by the form and its tests.
 */

export function safeErrorFields(err: unknown): { name: string | null; type: string | null; code: string | null } {
  const o = (err ?? {}) as { name?: unknown; type?: unknown; code?: unknown };
  const pick = (v: unknown) => (typeof v === "string" && /^[a-zA-Z0-9_.-]{1,60}$/.test(v) ? v : null);
  return { name: pick(o.name), type: pick(o.type), code: pick(o.code) };
}

/** The short on-screen reason: the stage, plus a safe code when there is one. */
export function failureLabel(stage: string, err?: unknown): string {
  const f = safeErrorFields(err);
  const code = f.code ?? f.type ?? f.name;
  return code ? `${stage} (${code})` : stage;
}

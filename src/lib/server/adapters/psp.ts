import "server-only";
import { deliverableAccountEmail } from "../../phoneAuth";
import { env } from "../env";
import { hmacHex, safeEqual } from "../crypto";
import { problem } from "../problem";
import { PspError, stripe } from "../stripe";

/**
 * The payment processor, behind one interface. ADR-07, FR-BIL-014.
 *
 * Every charge, subscription change, refund and hosted page goes through
 * `psp()`. Card data never reaches this application: a card is typed into the
 * processor's own fields (its hosted page, or its card frames inside this
 * site's payment form), cards are managed on its hosted portal, and off-session
 * charges reference a payment method the processor already stores.
 *
 * FR-BIL-014 asks, for the Israeli market, for a local processor supporting ILS
 * and Israeli cards. Stripe is implemented here, in ILS. Which local processor
 * to add is a commercial decision; adding it means implementing this interface
 * against that processor's published API — nothing outside this file changes.
 * PSP_PROVIDER selects the adapter, and an unimplemented name reports "not
 * configured" rather than pretending.
 *
 * Webhooks are normalised into a small set of domain events (`PspEvent`), so
 * the code that applies them (api/billing.ts) never reads a Stripe object.
 */

export interface PspSubscriptionItem {
  id: string;
  priceId: string | null;
  unitAmount?: number | null;
  currency?: string | null;
  quantity: number;
}

export interface PspSubscription {
  id: string;
  customerId: string | null;
  /** trialing | active | past_due | canceled | unpaid | incomplete | incomplete_expired | paused */
  status: string;
  /** Unix seconds. */
  currentPeriodEnd: number | null;
  cancelAtPeriodEnd: boolean;
  /** Unix seconds; null when the subscription has no trial. */
  trialEnd: number | null;
  metadata: Record<string, string>;
  items: PspSubscriptionItem[];
}

export interface PspPaymentMethod {
  id: string;
  brand: string | null;
  last4: string | null;
  expMonth: number | null;
  expYear: number | null;
}

/**
 * The payment a plan switch is waiting on: the invoice the pending update
 * made, and its PaymentIntent, which the browser confirms with the card's
 * re-entered CVC (and 3-D Secure when the bank asks).
 */
export interface PspSwitchPayment {
  invoiceId: string | null;
  /** The provider's own page for this invoice: where it can be paid without Stripe.js. */
  hostedInvoiceUrl: string | null;
  intentId: string | null;
  clientSecret: string | null;
  /** requires_payment_method | requires_action | requires_confirmation | processing | succeeded … */
  intentStatus: string | null;
  /** The card to confirm with: the one the attempt used, else the subscription's default. */
  paymentMethodId: string | null;
  /** Why the automatic attempt did not complete, as the provider put it. */
  errorCode: string | null;
  declineCode: string | null;
  /** The charge's risk outcome: "blocked" when Radar stopped it. */
  outcomeType: string | null;
}

export interface PspSubscriptionChange {
  subscription: PspSubscription;
  /** The change waits on its payment (a pending update): nothing is applied yet. */
  pending: boolean;
  payment: PspSwitchPayment | null;
}

export interface PspCheckout {
  id: string;
  /** The provider's hosted page; null for a checkout paid on this site. */
  url: string | null;
  /** What the browser builds this site's payment form with; null for a hosted page. */
  clientSecret: string | null;
}

/**
 * Where a checkout shows its card form. Hosted: the provider's own page, which
 * returns to successUrl or cancelUrl. Embedded: this site's own payment form —
 * its summary, its pay button, the provider's card fields and wallet buttons
 * inside it (Stripe Elements on a Checkout Session). returnUrl is used only
 * when a payment method has to leave the page (a bank redirect); otherwise the
 * form reports completion itself.
 */
export type CheckoutPage = { embedded: { returnUrl: string } } | { embedded?: undefined };

export type PspEvent =
  | {
      type: "checkout.completed";
      mode: string;
      checkoutId: string;
      customerId: string | null;
      subscriptionId: string | null;
      paymentRef: string | null;
      amountTotal: number | null;
      currency: string | null;
      clientReferenceId: string | null;
      metadata: Record<string, string>;
    }
  | { type: "subscription.changed"; subscription: PspSubscription }
  | { type: "subscription.deleted"; subscription: PspSubscription }
  | { type: "subscription.trial_will_end"; subscription: PspSubscription }
  | {
      type: "invoice.paid";
      invoiceId: string;
      customerId: string | null;
      subscriptionId: string | null;
      paymentRef: string | null;
      amountPaid: number;
      currency: string;
      billingReason: string | null;
      description: string | null;
      /**
       * The price of the first line that charges (a plan switch's invoice also
       * credits the old price): names the plan paid for, which the invoice's
       * subscription metadata may not (a pending update carries none).
       */
      chargedPriceId: string | null;
      metadata: Record<string, string>;
    }
  | {
      type: "invoice.payment_failed";
      invoiceId: string;
      customerId: string | null;
      subscriptionId: string | null;
      /**
       * Stripe's billing_reason: "subscription_cycle" is a renewal that failed;
       * "subscription_update" is a plan switch whose payment failed, which
       * leaves the subscription exactly as it was.
       */
      billingReason: string | null;
      metadata: Record<string, string>;
    }
  | {
      type: "payment.succeeded";
      paymentRef: string;
      customerId: string | null;
      amount: number;
      currency: string;
      metadata: Record<string, string>;
    }
  | {
      type: "payment.refunded";
      paymentRef: string | null;
      customerId: string | null;
      /** Total refunded on the payment so far, not this refund alone. */
      amountRefunded: number;
      latestRefundId: string | null;
      metadata: Record<string, string>;
    }
  | { type: "ignored"; providerType: string };

export interface PaymentProvider {
  readonly name: string;
  readonly configured: boolean;

  /** A checkout that starts a subscription; card entry happens there. */
  createSubscriptionCheckout(input: CheckoutPage & {
    priceId: string;
    customerId: string | null;
    customerEmail: string;
    /**
     * Unix seconds at which a card-gated trial ends and the first charge falls,
     * or null for no trial. An exact instant rather than a day count, so the
     * date stated beside the card form is the date charged (FR-BIL-016).
     */
    trialEnd: number | null;
    successUrl: string;
    cancelUrl: string;
    clientReferenceId: string;
    metadata: Record<string, string>;
    /** Shown beside the pay button on the hosted page — the exact charge and date (FR-BIL-016). */
    submitMessage: string | null;
    idempotencyKey: string;
  }): Promise<PspCheckout>;

  /** A checkout for a one-off purchase (top-up hours). */
  createPaymentCheckout(input: CheckoutPage & {
    unitAmountAgorot: number;
    quantity: number;
    currency: string;
    productName: string;
    description: string;
    customerId: string | null;
    customerEmail: string;
    /** Keep the card for later off-session charges (auto-recharge). */
    saveCard: boolean;
    successUrl: string;
    cancelUrl: string;
    clientReferenceId: string;
    metadata: Record<string, string>;
    submitMessage: string | null;
    idempotencyKey: string;
  }): Promise<PspCheckout>;

  /** The processor's hosted page for cards and billing details. */
  createPortalSession(customerId: string, returnUrl: string): Promise<{ url: string }>;

  /**
   * A customer for a workspace's first checkout. Keyed to the workspace, so two
   * checkouts opened together are the same customer's rather than two strangers'.
   */
  createCustomer(input: { email: string; metadata: Record<string, string>; idempotencyKey: string }): Promise<string>;
  /** The customer's subscriptions that bill, or are being paid for right now. */
  liveSubscriptionIds(customerId: string): Promise<string[]>;
  /** Expires the customer's open checkout pages, so only the newest one can be paid. */
  expireOpenCheckouts(customerId: string): Promise<number>;

  /**
   * The id of an active recurring price for exactly this amount, creating the
   * product and price when none exists. `lookupKey` names the slot (plan and
   * interval), so a repeat call finds the same price instead of making another.
   */
  ensureRecurringPrice(input: {
    lookupKey: string;
    productId: string;
    productName: string;
    unitAmount: number;
    currency: string;
    interval: "month" | "year";
  }): Promise<string>;

  /**
   * The payment behind a paid invoice, read from the processor. A webhook
   * endpoint on a newer API version than this client's leaves it out of the
   * event, and without it a paid invoice reads as a zero one.
   */
  invoicePaymentRef(invoiceId: string): Promise<string | null>;

  /** null when the processor has no such subscription. */
  getSubscription(id: string): Promise<PspSubscription | null>;
  listSubscriptions(status: string, startingAfter: string | null): Promise<{ data: PspSubscription[]; hasMore: boolean }>;
  updateSubscription(
    id: string,
    input: {
      cancelAtPeriodEnd?: boolean;
      items?: { id?: string; priceId?: string; quantity?: number; deleted?: boolean }[];
      metadata?: Record<string, string>;
      proration?: "create_prorations" | "always_invoice" | "none";
      /** End a running trial now, so the new price bills today. */
      endTrialNow?: boolean;
      /**
       * "error_if_incomplete": when the change's invoice cannot be paid, the
       * request fails and the subscription is left exactly as it was — no new
       * plan granted against an unpaid invoice.
       */
      paymentBehavior?: "error_if_incomplete";
    },
    idempotencyKey?: string,
  ): Promise<PspSubscription>;
  cancelSubscriptionNow(id: string, idempotencyKey: string): Promise<PspSubscription>;

  /**
   * What a plan switch charges today: the preview of the invoice the update
   * would make (prorations, the trial ended now), at `prorationDate`, so the
   * update itself prorates to the same second. Agorot.
   */
  previewSubscriptionChange(input: {
    subscriptionId: string;
    items: { id?: string; priceId?: string; quantity?: number; deleted?: boolean }[];
    endTrialNow: boolean;
    prorationDate: number;
  }): Promise<{ amountDue: number; currency: string }>;

  /**
   * A plan switch that charges, as a pending update: the provider invoices it
   * and the new items apply only once that invoice is paid. When its
   * immediate attempt does not complete (a Radar block, the bank asking for
   * 3-D Secure), the change stays pending and `payment` carries what the
   * browser needs to finish it with the customer present. No metadata and no
   * deleted items: a pending update accepts neither.
   */
  requestSubscriptionChange(
    id: string,
    input: {
      items: { id: string; priceId?: string; quantity?: number }[];
      endTrialNow: boolean;
      prorationDate: number;
    },
    idempotencyKey: string,
  ): Promise<PspSubscriptionChange>;

  /** The card a subscription's invoices are charged to: its own default, else the customer's. */
  subscriptionCard(subscriptionId: string): Promise<PspPaymentMethod | null>;

  /** The stored card an off-session charge would use, or null when there is none. */
  defaultPaymentMethod(customerId: string): Promise<PspPaymentMethod | null>;
  chargeOffSession(input: {
    customerId: string;
    paymentMethodId: string;
    amountAgorot: number;
    currency: string;
    description: string;
    metadata: Record<string, string>;
    idempotencyKey: string;
  }): Promise<{ paymentRef: string; status: string }>;
  refund(input: {
    paymentRef: string;
    amountAgorot: number;
    metadata: Record<string, string>;
    idempotencyKey: string;
  }): Promise<{ id: string; amountAgorot: number; status: string }>;

  verifyWebhook(raw: string, headers: Headers): boolean;
  /** The envelope of a verified webhook body, or null when it is not one. */
  parseWebhook(raw: string): { id: string; type: string; created: number } | null;
  normalizeEvent(type: string, payload: unknown): PspEvent;
}

// ---------------------------------------------------------------------------
// Stripe
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** A field that is either an id or an expanded object carrying one. */
const idOf = (v: unknown): string | null =>
  typeof v === "string" ? v : v && typeof v === "object" ? str((v as Obj).id) : null;
const meta = (v: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (v && typeof v === "object") {
    for (const [k, val] of Object.entries(v as Obj)) if (typeof val === "string") out[k] = val;
  }
  return out;
};

function toSubscription(o: Obj): PspSubscription {
  const items = ((o.items as Obj | undefined)?.data as Obj[] | undefined) ?? [];
  // Newer API versions moved the period end from the subscription onto its items.
  const periodEnd = num(o.current_period_end) ?? num(items[0]?.current_period_end) ?? null;
  return {
    id: str(o.id) ?? "",
    customerId: idOf(o.customer),
    status: str(o.status) ?? "incomplete",
    currentPeriodEnd: periodEnd,
    // A portal cancellation in newer versions sets cancel_at instead of the flag.
    cancelAtPeriodEnd: o.cancel_at_period_end === true || num(o.cancel_at) !== null,
    trialEnd: num(o.trial_end),
    metadata: meta(o.metadata),
    items: items.map((i) => ({
      id: str(i.id) ?? "",
      priceId: idOf(i.price),
      unitAmount: num((i.price as Obj | undefined)?.unit_amount),
      currency: str((i.price as Obj | undefined)?.currency),
      quantity: num(i.quantity) ?? 1,
    })),
  };
}

/**
 * The price of an invoice's first line that charges: the line's price in the
 * 2024 shape, or `pricing.price_details.price` in newer ones.
 */
function chargedPrice(lines: Obj[]): string | null {
  for (const line of lines) {
    if ((num(line.amount) ?? 0) <= 0) continue;
    const pricing = ((line.pricing as Obj | undefined)?.price_details ?? {}) as Obj;
    const price = idOf(line.price) ?? idOf(pricing.price);
    if (price) return price;
  }
  return null;
}

/** Stripe's `t=…,v1=…` scheme over `${timestamp}.${body}`, with a replay window. */
export function verifyStripeSignature(
  payload: string,
  header: string,
  secret: string,
  toleranceSeconds = 300,
): boolean {
  const parts = new Map<string, string[]>();
  for (const piece of header.split(",")) {
    const [k, ...v] = piece.split("=");
    const key = k.trim();
    parts.set(key, [...(parts.get(key) ?? []), v.join("=")]);
  }
  const timestamp = Number(parts.get("t")?.[0]);
  if (!Number.isFinite(timestamp)) return false;
  if (Math.abs(Date.now() / 1000 - timestamp) > toleranceSeconds) return false;
  const expected = hmacHex(secret, `${timestamp}.${payload}`);
  // Stripe may send several v1 signatures during a secret rotation.
  return (parts.get("v1") ?? []).some((sig) => safeEqual(expected, sig));
}

function withMetadata(prefix: string, metadata: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(metadata)) out[`${prefix}[${k}]`] = v;
  return out;
}

/**
 * The Stripe-Version a checkout paid on this site is created at. The form is
 * Stripe Elements on a Checkout Session (`ui_mode: "elements"`), which
 * exists only from 2026-03-25.dahlia — the release @stripe/stripe-js 9 loads
 * (js.stripe.com/dahlia), so the session and the script that renders it are
 * the same release. Only this one request uses it: every other call, and the
 * shapes read back, stay on STRIPE_API_VERSION. A session is a page; what it
 * creates (the subscription, the payment) is read at the pinned version, and
 * webhooks arrive at the endpoint's own version as before.
 *
 * Moving it means moving @stripe/stripe-js to the matching major with it.
 */
export const ELEMENTS_API_VERSION = "2026-03-25.dahlia";
/** Funding restrictions apply only to new subscription Checkout Sessions, including hosted fallback. */
export const SUBSCRIPTION_CHECKOUT_API_VERSION = "2026-08-26.dahlia";

/** Stripe's fields for where the card form lives: its hosted page, or this site's own. */
function pageFields(input: CheckoutPage & { successUrl: string; cancelUrl: string }): Record<string, string> {
  if (!input.embedded) return { success_url: input.successUrl, cancel_url: input.cancelUrl };
  return {
    ui_mode: "elements",
    // Cards and wallets finish inside the form; only a redirect-based method
    // leaves, and comes back here.
    return_url: input.embedded.returnUrl,
    // Link would otherwise offer itself in the card form and as an express
    // button beside Apple Pay and Google Pay.
    "wallet_options[link][display]": "never",
  };
}

/**
 * The text beside the provider's pay button: on its hosted page only. On this
 * site the summary above the form says it, and Stripe refuses custom_text on
 * an Elements session.
 */
function submitText(input: CheckoutPage & { submitMessage: string | null }): Record<string, string> {
  return input.submitMessage && !input.embedded
    ? { "custom_text[submit][message]": input.submitMessage.slice(0, 1200) }
    : {};
}

/** A card PaymentMethod (expanded) as the interface's PspPaymentMethod. */
function cardOf(pm: Obj | null | undefined): PspPaymentMethod | null {
  if (!pm || typeof pm !== "object") return null;
  const c = (pm.card ?? {}) as Obj;
  return {
    id: str(pm.id) ?? "",
    brand: str(c.brand),
    last4: str(c.last4),
    expMonth: num(c.exp_month),
    expYear: num(c.exp_year),
  };
}

function stripeProvider(): PaymentProvider {
  return {
    name: "stripe",
    get configured() {
      return !!env.pspSecretKey;
    },

    async createSubscriptionCheckout(input) {
      const form: Record<string, string> = {
        mode: "subscription",
        "line_items[0][price]": input.priceId,
        "line_items[0][quantity]": "1",
        ...pageFields(input),
        client_reference_id: input.clientReferenceId,
        // Card required even for a trial: a card-gated trial is what FR-BIL-016 describes.
        payment_method_collection: "always",
        // Stripe enforces this for card entry and cards selected through wallets.
        "payment_method_types[0]": "card",
        "payment_method_options[card][restrictions][funding_types_blocked][0]": "debit",
        ...withMetadata("metadata", input.metadata),
        // Copied onto the subscription, so its later events say which workspace
        // they belong to.
        ...withMetadata("subscription_data[metadata]", input.metadata),
        ...(input.customerId ? { customer: input.customerId } : (deliverableAccountEmail(input.customerEmail) ? { customer_email: input.customerEmail } : {})),
      };
      if (input.trialEnd) {
        form["subscription_data[trial_end]"] = String(input.trialEnd);
        form["subscription_data[trial_settings][end_behavior][missing_payment_method]"] = "cancel";
      }
      // From 2025-09-30 a new subscription defaults to flexible billing mode,
      // which prorates and invoices differently. Both hosted and in-app
      // subscription checkouts preserve classic billing so later plan
      // changes behave like existing subscriptions.
      form["subscription_data[billing_mode][type]"] = "classic";
      Object.assign(form, submitText(input));
      const session = await stripe<{ id: string; url: string | null; client_secret?: string | null }>("checkout/sessions", {
        form,
        idempotencyKey: input.idempotencyKey,
        apiVersion: SUBSCRIPTION_CHECKOUT_API_VERSION,
      });
      return { id: session.id, url: session.url ?? null, clientSecret: session.client_secret ?? null };
    },

    async createPaymentCheckout(input) {
      const form: Record<string, string> = {
        mode: "payment",
        "line_items[0][price_data][currency]": input.currency.toLowerCase(),
        "line_items[0][price_data][unit_amount]": String(input.unitAmountAgorot),
        "line_items[0][price_data][product_data][name]": input.productName,
        "line_items[0][price_data][product_data][description]": input.description,
        "line_items[0][quantity]": String(input.quantity),
        ...pageFields(input),
        client_reference_id: input.clientReferenceId,
        ...withMetadata("metadata", input.metadata),
        // The payment itself carries the workspace too, so payment events resolve.
        ...withMetadata("payment_intent_data[metadata]", input.metadata),
        ...(input.customerId
          ? { customer: input.customerId }
          : { ...(deliverableAccountEmail(input.customerEmail) ? { customer_email: input.customerEmail } : {}), customer_creation: "always" }),
      };
      if (input.saveCard) form["payment_intent_data[setup_future_usage]"] = "off_session";
      Object.assign(form, submitText(input));
      const session = await stripe<{ id: string; url: string | null; client_secret?: string | null }>("checkout/sessions", {
        form,
        idempotencyKey: input.idempotencyKey,
        ...(input.embedded ? { apiVersion: ELEMENTS_API_VERSION } : {}),
      });
      return { id: session.id, url: session.url ?? null, clientSecret: session.client_secret ?? null };
    },

    async ensureRecurringPrice(input) {
      const currency = input.currency.toLowerCase();
      const found = await stripe<{ data: Obj[] }>(
        `prices?active=true&limit=1&lookup_keys[]=${encodeURIComponent(input.lookupKey)}`,
      );
      const current = found.data[0];
      const recurring = (current?.recurring ?? {}) as Obj;
      if (
        current &&
        num(current.unit_amount) === input.unitAmount &&
        str(current.currency) === currency &&
        str(recurring.interval) === input.interval &&
        num(recurring.interval_count) === 1
      ) {
        return str(current.id)!;
      }
      try {
        await stripe<Obj>(`products/${encodeURIComponent(input.productId)}`);
      } catch (err) {
        if (!(err instanceof PspError) || err.httpStatus !== 404) throw err;
        await stripe<Obj>("products", {
          form: { id: input.productId, name: input.productName },
          idempotencyKey: `product:${input.productId}`,
        });
      }
      // A changed amount gets a new price; the lookup key moves to it, and the
      // old price keeps billing the subscriptions already on it.
      const price = await stripe<Obj>("prices", {
        form: {
          product: input.productId,
          currency,
          unit_amount: String(input.unitAmount),
          "recurring[interval]": input.interval,
          lookup_key: input.lookupKey,
          transfer_lookup_key: "true",
          // Plan prices are VAT-inclusive.
          tax_behavior: "inclusive",
        },
        idempotencyKey: `price:${input.lookupKey}:${input.unitAmount}:${currency}`,
      });
      return str(price.id)!;
    },

    async createPortalSession(customerId, returnUrl) {
      const session = await stripe<{ url: string }>("billing_portal/sessions", {
        form: { customer: customerId, return_url: returnUrl },
      });
      return { url: session.url };
    },

    async createCustomer(input) {
      const customer = await stripe<Obj>("customers", {
        form: { ...(deliverableAccountEmail(input.email) ? { email: input.email } : {}), ...withMetadata("metadata", input.metadata) },
        idempotencyKey: input.idempotencyKey,
      });
      return str(customer.id) ?? "";
    },

    async liveSubscriptionIds(customerId) {
      const qs = new URLSearchParams({ customer: customerId, status: "all", limit: "20" });
      const page = await stripe<{ data: Obj[] }>(`subscriptions?${qs.toString()}`);
      // incomplete: a first payment in flight (3-D Secure) — a second checkout
      // now would be a second subscription once both complete.
      const billing = new Set(["active", "trialing", "past_due", "unpaid", "incomplete"]);
      return page.data.filter((s) => billing.has(str(s.status) ?? "")).map((s) => str(s.id) ?? "");
    },

    async expireOpenCheckouts(customerId) {
      const qs = new URLSearchParams({ customer: customerId, status: "open", limit: "20" });
      const page = await stripe<{ data: Obj[] }>(`checkout/sessions?${qs.toString()}`);
      let expired = 0;
      for (const session of page.data) {
        const id = str(session.id);
        if (!id) continue;
        try {
          await stripe<Obj>(`checkout/sessions/${encodeURIComponent(id)}/expire`, { form: {}, idempotencyKey: `expire:${id}` });
          expired++;
        } catch (err) {
          // Completed or expired between the list and this call: nothing to close.
          if (!(err instanceof PspError) || (err.httpStatus !== 400 && err.httpStatus !== 404)) throw err;
        }
      }
      return expired;
    },

    async invoicePaymentRef(invoiceId) {
      const path = `invoices/${encodeURIComponent(invoiceId)}`;
      // Requests are pinned to an API version (STRIPE_API_VERSION) that still
      // carries payment_intent and charge on the invoice itself.
      const invoice = await stripe<Obj>(path);
      const direct = idOf(invoice.payment_intent) ?? idOf(invoice.charge);
      if (direct) return direct;
      // Newer versions list payments instead, and only when asked for.
      const expanded = await stripe<Obj>(`${path}?expand[]=payments`);
      const payments = ((expanded.payments as Obj | undefined)?.data as Obj[] | undefined) ?? [];
      const payment = (payments[0]?.payment ?? {}) as Obj;
      return idOf(payment.payment_intent) ?? idOf(payment.charge);
    },

    async getSubscription(id) {
      try {
        return toSubscription(await stripe<Obj>(`subscriptions/${encodeURIComponent(id)}`));
      } catch (err) {
        if (err instanceof PspError && err.httpStatus === 404) return null;
        throw err;
      }
    },

    async listSubscriptions(status, startingAfter) {
      const qs = new URLSearchParams({ status, limit: "100" });
      if (startingAfter) qs.set("starting_after", startingAfter);
      const page = await stripe<{ data: Obj[]; has_more: boolean }>(`subscriptions?${qs.toString()}`);
      return { data: page.data.map(toSubscription), hasMore: page.has_more };
    },

    async updateSubscription(id, input, idempotencyKey) {
      const form: Record<string, string> = {};
      if (input.cancelAtPeriodEnd !== undefined) form.cancel_at_period_end = String(input.cancelAtPeriodEnd);
      (input.items ?? []).forEach((item, i) => {
        if (item.id) form[`items[${i}][id]`] = item.id;
        if (item.priceId) form[`items[${i}][price]`] = item.priceId;
        if (item.quantity !== undefined) form[`items[${i}][quantity]`] = String(item.quantity);
        if (item.deleted) form[`items[${i}][deleted]`] = "true";
      });
      Object.assign(form, withMetadata("metadata", input.metadata ?? {}));
      if (input.proration) form.proration_behavior = input.proration;
      if (input.endTrialNow) form.trial_end = "now";
      if (input.paymentBehavior) form.payment_behavior = input.paymentBehavior;
      return toSubscription(
        await stripe<Obj>(`subscriptions/${encodeURIComponent(id)}`, { form, idempotencyKey }),
      );
    },

    async cancelSubscriptionNow(id, idempotencyKey) {
      return toSubscription(
        await stripe<Obj>(`subscriptions/${encodeURIComponent(id)}`, { method: "DELETE", idempotencyKey }),
      );
    },

    async previewSubscriptionChange(input) {
      const form: Record<string, string> = {
        subscription: input.subscriptionId,
        "subscription_details[proration_behavior]": "always_invoice",
        "subscription_details[proration_date]": String(input.prorationDate),
      };
      input.items.forEach((item, i) => {
        if (item.id) form[`subscription_details[items][${i}][id]`] = item.id;
        if (item.priceId) form[`subscription_details[items][${i}][price]`] = item.priceId;
        if (item.quantity !== undefined) form[`subscription_details[items][${i}][quantity]`] = String(item.quantity);
        if (item.deleted) form[`subscription_details[items][${i}][deleted]`] = "true";
      });
      if (input.endTrialNow) form["subscription_details[trial_end]"] = "now";
      const invoice = await stripe<Obj>("invoices/create_preview", { form });
      return { amountDue: num(invoice.amount_due) ?? 0, currency: str(invoice.currency) ?? "ils" };
    },

    async requestSubscriptionChange(id, input, idempotencyKey) {
      const form: Record<string, string> = {
        payment_behavior: "pending_if_incomplete",
        proration_behavior: "always_invoice",
        proration_date: String(input.prorationDate),
        // What the browser needs when the attempt does not complete, and why it did not.
        "expand[0]": "latest_invoice.payment_intent.latest_charge",
      };
      input.items.forEach((item, i) => {
        form[`items[${i}][id]`] = item.id;
        if (item.priceId) form[`items[${i}][price]`] = item.priceId;
        if (item.quantity !== undefined) form[`items[${i}][quantity]`] = String(item.quantity);
      });
      if (input.endTrialNow) form.trial_end = "now";
      const o = await stripe<Obj>(`subscriptions/${encodeURIComponent(id)}`, { form, idempotencyKey });
      const pending = !!o.pending_update && typeof o.pending_update === "object";
      const invoice = o.latest_invoice && typeof o.latest_invoice === "object" ? (o.latest_invoice as Obj) : null;
      const intent = invoice?.payment_intent && typeof invoice.payment_intent === "object" ? (invoice.payment_intent as Obj) : null;
      const error = (intent?.last_payment_error ?? null) as Obj | null;
      const charge = intent?.latest_charge && typeof intent.latest_charge === "object" ? (intent.latest_charge as Obj) : null;
      const payment: PspSwitchPayment | null = invoice
        ? {
            invoiceId: str(invoice.id),
            hostedInvoiceUrl: str(invoice.hosted_invoice_url),
            intentId: str(intent?.id),
            clientSecret: str(intent?.client_secret),
            intentStatus: str(intent?.status),
            paymentMethodId: idOf(intent?.payment_method) ?? idOf(error?.payment_method) ?? idOf(o.default_payment_method),
            errorCode: str(error?.code),
            declineCode: str(error?.decline_code),
            outcomeType: str(((charge?.outcome ?? {}) as Obj).type),
          }
        : null;
      return { subscription: toSubscription(o), pending, payment };
    },

    async subscriptionCard(subscriptionId) {
      const sub = await stripe<Obj>(
        `subscriptions/${encodeURIComponent(subscriptionId)}?expand[]=default_payment_method`,
      );
      const own = cardOf(sub.default_payment_method as Obj | null);
      if (own?.id) return own;
      const customer = idOf(sub.customer);
      return customer ? this.defaultPaymentMethod(customer) : null;
    },

    async defaultPaymentMethod(customerId) {
      const card = cardOf;
      const customer = await stripe<Obj>(
        `customers/${encodeURIComponent(customerId)}?expand[]=invoice_settings.default_payment_method`,
      );
      if (customer.deleted === true) return null;
      const preferred = card(((customer.invoice_settings ?? {}) as Obj).default_payment_method as Obj | null);
      if (preferred?.id) return preferred;
      const listed = await stripe<{ data: Obj[] }>(
        `customers/${encodeURIComponent(customerId)}/payment_methods?type=card&limit=1`,
      );
      return card(listed.data[0] ?? null);
    },

    async chargeOffSession(input) {
      const intent = await stripe<Obj>("payment_intents", {
        form: {
          amount: String(input.amountAgorot),
          currency: input.currency.toLowerCase(),
          customer: input.customerId,
          payment_method: input.paymentMethodId,
          off_session: "true",
          confirm: "true",
          description: input.description,
          ...withMetadata("metadata", input.metadata),
        },
        idempotencyKey: input.idempotencyKey,
      });
      return { paymentRef: str(intent.id) ?? "", status: str(intent.status) ?? "unknown" };
    },

    async refund(input) {
      const refund = await stripe<Obj>("refunds", {
        form: {
          payment_intent: input.paymentRef,
          amount: String(input.amountAgorot),
          reason: "requested_by_customer",
          ...withMetadata("metadata", input.metadata),
        },
        idempotencyKey: input.idempotencyKey,
      });
      return { id: str(refund.id) ?? "", amountAgorot: num(refund.amount) ?? 0, status: str(refund.status) ?? "unknown" };
    },

    verifyWebhook(raw, headers) {
      if (!env.pspWebhookSecret) return false;
      return verifyStripeSignature(raw, headers.get("stripe-signature") ?? "", env.pspWebhookSecret);
    },

    parseWebhook(raw) {
      try {
        const event = JSON.parse(raw) as Obj;
        const id = str(event.id);
        const type = str(event.type);
        const created = num(event.created);
        return id && type && created !== null ? { id, type, created } : null;
      } catch {
        return null;
      }
    },

    normalizeEvent(type, payload) {
      const o = (((payload as Obj)?.data as Obj | undefined)?.object ?? {}) as Obj;
      switch (type) {
        case "checkout.session.completed":
          return {
            type: "checkout.completed",
            mode: str(o.mode) ?? "payment",
            checkoutId: str(o.id) ?? "",
            customerId: idOf(o.customer),
            subscriptionId: idOf(o.subscription),
            paymentRef: idOf(o.payment_intent),
            amountTotal: num(o.amount_total),
            currency: str(o.currency),
            clientReferenceId: str(o.client_reference_id),
            metadata: meta(o.metadata),
          };
        case "customer.subscription.created":
        case "customer.subscription.updated":
        case "customer.subscription.pending_update_applied":
          return { type: "subscription.changed", subscription: toSubscription(o) };
        case "customer.subscription.deleted":
          return { type: "subscription.deleted", subscription: toSubscription(o) };
        case "customer.subscription.trial_will_end":
          return { type: "subscription.trial_will_end", subscription: toSubscription(o) };
        case "invoice.paid":
        case "invoice.payment_succeeded": {
          // The subscription and its metadata sit on the invoice itself in older
          // versions and under `parent` in newer ones; the payment likewise.
          const parent = ((o.parent as Obj | undefined)?.subscription_details ?? {}) as Obj;
          const payments = ((o.payments as Obj | undefined)?.data as Obj[] | undefined) ?? [];
          const firstPayment = (payments[0]?.payment ?? {}) as Obj;
          const lines = ((o.lines as Obj | undefined)?.data as Obj[] | undefined) ?? [];
          return {
            type: "invoice.paid",
            invoiceId: str(o.id) ?? "",
            customerId: idOf(o.customer),
            subscriptionId: idOf(o.subscription) ?? idOf(parent.subscription),
            paymentRef: idOf(o.payment_intent) ?? idOf(firstPayment.payment_intent) ?? idOf(o.charge),
            amountPaid: num(o.amount_paid) ?? 0,
            currency: str(o.currency) ?? "ils",
            billingReason: str(o.billing_reason),
            description: str(lines[0]?.description),
            chargedPriceId: chargedPrice(lines),
            metadata: {
              ...meta(parent.metadata),
              ...meta((o.subscription_details as Obj | undefined)?.metadata),
              ...meta(o.metadata),
            },
          };
        }
        case "invoice.payment_failed": {
          const parent = ((o.parent as Obj | undefined)?.subscription_details ?? {}) as Obj;
          return {
            type: "invoice.payment_failed",
            invoiceId: str(o.id) ?? "",
            customerId: idOf(o.customer),
            subscriptionId: idOf(o.subscription) ?? idOf(parent.subscription),
            billingReason: str(o.billing_reason),
            metadata: {
              ...meta(parent.metadata),
              ...meta((o.subscription_details as Obj | undefined)?.metadata),
              ...meta(o.metadata),
            },
          };
        }
        case "payment_intent.succeeded":
          return {
            type: "payment.succeeded",
            paymentRef: str(o.id) ?? "",
            customerId: idOf(o.customer),
            amount: num(o.amount_received) ?? num(o.amount) ?? 0,
            currency: str(o.currency) ?? "ils",
            metadata: meta(o.metadata),
          };
        case "charge.refunded": {
          const refunds = ((o.refunds as Obj | undefined)?.data as Obj[] | undefined) ?? [];
          return {
            type: "payment.refunded",
            paymentRef: idOf(o.payment_intent) ?? str(o.id),
            customerId: idOf(o.customer),
            amountRefunded: num(o.amount_refunded) ?? 0,
            latestRefundId: str(refunds[0]?.id),
            metadata: meta(o.metadata),
          };
        }
        default:
          return { type: "ignored", providerType: type };
      }
    },
  };
}

/**
 * A processor named in PSP_PROVIDER that has no adapter here. Every call
 * reports "not configured" by name — never a silent fallback to another one.
 */
function unimplementedProvider(name: string): PaymentProvider {
  const refuse = async (): Promise<never> => {
    throw problem.notConfigured(`Payment processor "${name}" (PSP_PROVIDER) has no adapter`);
  };
  return {
    name,
    configured: false,
    createSubscriptionCheckout: refuse,
    createPaymentCheckout: refuse,
    createPortalSession: refuse,
    ensureRecurringPrice: refuse,
    createCustomer: refuse,
    liveSubscriptionIds: refuse,
    expireOpenCheckouts: refuse,
    invoicePaymentRef: refuse,
    getSubscription: refuse,
    listSubscriptions: refuse,
    updateSubscription: refuse,
    cancelSubscriptionNow: refuse,
    previewSubscriptionChange: refuse,
    requestSubscriptionChange: refuse,
    subscriptionCard: refuse,
    defaultPaymentMethod: refuse,
    chargeOffSession: refuse,
    refund: refuse,
    verifyWebhook: () => false,
    parseWebhook: () => null,
    normalizeEvent: (type) => ({ type: "ignored", providerType: type }),
  };
}

export function psp(): PaymentProvider {
  return env.pspProvider === "stripe" ? stripeProvider() : unimplementedProvider(env.pspProvider);
}

/** The provider name stored against webhook events. */
export function pspName(): string {
  return env.pspProvider;
}

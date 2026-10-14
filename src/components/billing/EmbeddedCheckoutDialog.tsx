"use client";

import { loadStripe, type Stripe, type StripeEmbeddedCheckout } from "@stripe/stripe-js";
import { useEffect, useState } from "react";
import { CreditCard } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { Spinner } from "@/components/ui/Spinner";
import { useT } from "@/lib/i18n/client";

/**
 * The payment provider's card form, embedded on this site instead of sending
 * the page to the provider's own — in place on a page (`EmbeddedCheckout`, the
 * checkout page) or in a dialog (`EmbeddedCheckoutDialog`, a top-up from
 * settings). Card data is entered in the provider's iframe and never reaches
 * this application.
 *
 * The provider allows one embedded form at a time, so it is destroyed whenever
 * it leaves the page. Completion is reported by the form; what it bought is
 * still applied by the webhook, so `onComplete` only moves the page on.
 * When the provider's script cannot load (an ad blocker stops it), the form's
 * place offers the hosted page instead through `onFallback`.
 */

export interface EmbeddedCheckoutSession {
  clientSecret: string;
  publishableKey: string;
}

// One loader per key: loading the provider's script twice is not supported.
const loaders = new Map<string, Promise<Stripe | null>>();
function stripeFor(key: string): Promise<Stripe | null> {
  let loader = loaders.get(key);
  if (!loader) {
    loader = loadStripe(key);
    // A failed load (blocked, offline) may succeed later; do not cache it.
    loader.catch(() => loaders.delete(key));
    loaders.set(key, loader);
  }
  return loader;
}

// The provider refuses a second embedded form while one exists, so each form
// waits for the previous one to be built (and, if closed meanwhile, destroyed).
let previous: Promise<unknown> = Promise.resolve();

/** The provider's form, mounted where this is rendered. */
export function EmbeddedCheckout({
  session,
  onComplete,
  onFallback,
}: {
  session: EmbeddedCheckoutSession;
  onComplete: () => void;
  onFallback: () => void;
}) {
  const t = useT();
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const { clientSecret, publishableKey } = session;

  useEffect(() => {
    if (!host) return;
    let cancelled = false;
    let checkout: StripeEmbeddedCheckout | null = null;
    setState("loading");
    const run = previous
      .then(() => stripeFor(publishableKey))
      .then((stripe) => {
        // Closed while the script loaded: never build a form nobody will see.
        if (cancelled) return null;
        if (!stripe) throw new Error("payment script unavailable");
        return stripe.initEmbeddedCheckout({ clientSecret, onComplete });
      })
      .then((instance) => {
        if (!instance) return;
        if (cancelled) {
          instance.destroy();
          return;
        }
        checkout = instance;
        instance.mount(host);
        setState("ready");
      })
      .catch(() => {
        if (!cancelled) setState("failed");
      });
    previous = run;
    return () => {
      cancelled = true;
      checkout?.destroy();
    };
    // onComplete is read once per session: the form is built with it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clientSecret, publishableKey, host]);

  return (
    <>
      {state === "failed" ? (
        <div role="alert" className="space-y-3 text-[0.875rem] leading-6 text-[var(--ink-2)]">
          <p>{t("plat.checkout.formFailed")}</p>
          <Button size="sm" variant="secondary" onClick={onFallback}>
            {t("plat.checkout.openPaymentPage")}
          </Button>
        </div>
      ) : null}
      {state === "loading" ? (
        <p role="status" className="flex items-center justify-center gap-2 py-10 text-[0.875rem] text-[var(--muted)]">
          <Spinner size={16} /> {t("plat.checkout.formLoading")}
        </p>
      ) : null}
      {/* The provider mounts its iframe here. Laid out even while loading: a
          form mounted into a hidden box measures itself at zero width. */}
      <div ref={setHost} className={state === "failed" ? "hidden" : state === "ready" ? "min-h-[24rem]" : ""} />
    </>
  );
}

export function EmbeddedCheckoutDialog({
  session,
  onClose,
  onComplete,
  onFallback,
}: {
  /** The checkout to show; null closes the dialog. */
  session: EmbeddedCheckoutSession | null;
  onClose: () => void;
  onComplete: () => void;
  onFallback: () => void;
}) {
  const t = useT();
  return (
    <Modal open={!!session} onClose={onClose} title={t("plat.checkout.dialogTitle")} icon={<CreditCard size={17} />} width="lg">
      {session ? <EmbeddedCheckout session={session} onComplete={onComplete} onFallback={onFallback} /> : null}
    </Modal>
  );
}

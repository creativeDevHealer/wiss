"use client";

import { api, useStore } from "@/lib/store";
import { useEffect, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { marketingSnapshot, parseMarketingConsent, subscribeMarketing, trackMarketing, marketingPage, isConfirmedTrial } from "@/lib/marketing";

export function MarketingConsent() {
  const pathname = usePathname() ?? "/";
  const { signedIn, user } = useStore();
  const raw = useSyncExternalStore(subscribeMarketing, marketingSnapshot, () => "server");
  useEffect(() => {
    if (parseMarketingConsent(raw) === true && marketingPage(pathname)) trackMarketing("PageView", pathname);
  }, [raw, pathname]);
  useEffect(() => {
    if (!signedIn || parseMarketingConsent(raw) !== true) return;
    let cancelled = false;
    void api<{ registration_event?: string | null }>("/me").then((me) => {
      if (!cancelled && me.registration_event) trackMarketing("CompleteRegistration", "/register", me.registration_event);
    }).catch(() => {});
    void api<{ subscription: { status: string; trial_end: string | null } | null }>("/billing/subscription").then(({ subscription }) => {
      if (!cancelled && isConfirmedTrial(subscription)) trackMarketing("StartTrial", "/onboarding", `${user.id}:${subscription!.trial_end}`);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [raw, signedIn, user.id]);
  // Consent is managed in privacy settings, without an acquisition-page overlay.
  return null;
}

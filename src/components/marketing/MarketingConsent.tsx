"use client";

import { api, useStore } from "@/lib/store";
import { useEffect, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { marketingSnapshot, parseMarketingConsent, subscribeMarketing, trackMarketing, marketingPage } from "@/lib/marketing";
import { reportStartTrial } from "@/lib/marketing-trial";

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
      if (!cancelled && me.registration_event) trackMarketing("CompleteRegistration", "/register", me.registration_event, { eventId: me.registration_event });
    }).catch(() => {});
    void reportStartTrial(user.id);
    return () => { cancelled = true; };
  }, [raw, signedIn, user.id]);
  // Consent is managed in privacy settings, without an acquisition-page overlay.
  return null;
}

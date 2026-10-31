"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/store";
import { attributionFromLanding, encodeAttribution, sourceParamsFrom } from "@/lib/growth/attribution";

/**
 * Browser-side funnel milestones. [growth]
 *
 * First-party and cookie-less: a beacon to this site's own API carrying a
 * random id and the page's campaign labels (UTM, referrer host, path) —
 * never a person's data, and nothing stored in the browser for it. The Meta
 * pixel is separate and stays behind the settings consent.
 */

/** A random id for this page load (visit) or onboarding run. */
export function newFlowId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `f${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }
}

/** This page's first-touch labels, encoded for the API. */
export function currentAttribution(): string | null {
  try {
    return encodeAttribution(
      attributionFromLanding({ visitorId: newFlowId(), url: new URL(window.location.href), referrer: document.referrer }),
    );
  } catch {
    return null;
  }
}

export function sendFunnelEvent(event: "visit" | "onboarding_started" | "paywall_viewed", body: { flow_id?: string; attr?: string | null } = {}) {
  void api("/funnel/event", { method: "POST", json: { event, ...body } }).catch(() => {});
}

let visitSent = false;

/** One `visit` per page load of a public page. Renders nothing. */
export function VisitBeacon() {
  useEffect(() => {
    if (visitSent) return;
    visitSent = true;
    sendFunnelEvent("visit", { flow_id: newFlowId(), attr: currentAttribution() });
  }, []);
  return null;
}

/**
 * `"&utm_source=…"` for the current page, or "" — appended to a sign-up link
 * that already has a query. The app is another origin than the landing page,
 * so only the URL can carry the campaign onto the sign-up it leads to.
 * Resolved after hydration so the server render is unchanged.
 */
export function useSourceSuffix(): string {
  const [suffix, setSuffix] = useState("");
  useEffect(() => {
    try {
      const params = sourceParamsFrom(new URL(window.location.href));
      setSuffix(params ? `&${params}` : "");
    } catch {
      setSuffix("");
    }
  }, []);
  return suffix;
}

"use client";

import { useEffect, useState } from "react";
import {
  attributionFromLanding,
  encodeAttribution,
  sourceParamsFrom,
  GROWTH_ATTR_PARAM,
} from "@/lib/growth/attribution";

/**
 * First-party source capture, with no cookie and no browser storage. [growth]
 *
 * <SourceCapture /> on a public entry page sends one `visit` beacon per page
 * load: this entry's UTM labels, the external referrer's host, the landing
 * path, and a random per-load id that only de-duplicates the beacon itself.
 * An entry with no signal still counts — as the dashboard's "unknown" bucket.
 *
 * The source then travels onward in URLs only: `useSourceSuffix()` re-appends
 * the page's UTM parameters to the signup CTAs (the app lives on another
 * origin, so the URL is the only honest carrier), and the register page hands
 * the encoded record to the server with the signup itself.
 *
 * Nothing here is stored in the browser, so the privacy inventory
 * (lib/legal.ts) stays exactly as published. The accepted cost: attribution
 * survives one navigation chain, not a return visit days later.
 */

let sentThisLoad = false;

export function SourceCapture() {
  useEffect(() => {
    if (sentThisLoad) return;
    sentThisLoad = true;
    try {
      const attr = attributionFromLanding({
        visitorId: crypto.randomUUID(),
        url: new URL(window.location.href),
        referrer: document.referrer,
      });
      void fetch("/api/v1/growth/visit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ [GROWTH_ATTR_PARAM]: encodeAttribution(attr) }),
        keepalive: true,
      }).catch(() => {});
    } catch {
      // Measurement must never surface on a marketing page.
    }
  }, []);
  return null;
}

/**
 * `"&utm_source=…&utm_medium=…"` for the current page, or "" — ready to
 * append to a CTA href that already has a query string. Resolved after
 * hydration so the server render stays byte-identical.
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

/** The encoded attribution for THIS page's URL and referrer, or null. */
export function currentEncodedAttribution(): string | null {
  try {
    const attr = attributionFromLanding({
      visitorId: crypto.randomUUID(),
      url: new URL(window.location.href),
      referrer: document.referrer,
    });
    return encodeAttribution(attr);
  } catch {
    return null;
  }
}

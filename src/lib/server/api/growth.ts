import "server-only";
import { publicRoute, readJson } from "../http";
import { parseEncodedAttribution } from "../../growth/attribution";
import { recordGrowthEvent } from "../growth/events";

/**
 * POST /growth/visit — the landing beacon. [growth]
 *
 * The landing pages send one small POST per page load with the entry's
 * encoded source record. Anonymous by design, so publicRoute; the shared
 * public rate-limit bucket caps abuse, and the payload goes through the
 * hostile-input parser, so a crafted body can store nothing but clamped
 * labels. No cookie and no browser storage are involved anywhere.
 *
 * The response is always 204: a beacon has no caller to inform, and a
 * failure to measure must never surface in the product.
 */
export const POST_growthVisit = publicRoute(async ({ request }) => {
  let encoded: string | null = null;
  try {
    const body = await readJson<{ attr?: unknown }>(request);
    if (typeof body.attr === "string" && body.attr.length <= 2048) encoded = body.attr;
  } catch {
    // A malformed beacon is dropped, not answered with an error.
  }
  if (encoded) {
    await recordGrowthEvent({ event: "visit", attr: parseEncodedAttribution(encoded) });
  }
  return null; // 204
});

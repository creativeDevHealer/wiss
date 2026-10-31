import "server-only";
import { publicRoute, readJson } from "../http";
import { withService } from "../db";
import { parseEncodedAttribution } from "../../growth/attribution";
import { cleanFlowId } from "../../onboarding-draft";
import { recordFunnel } from "../funnel";
import { isFunnelHost } from "../../funnel-rules";

/**
 * POST /funnel/event {event, flow_id?, attr?} — the milestones only the
 * browser sees. [growth]
 *
 *   visit               a public page load (flow_id = that load's random id)
 *   onboarding_started  a visitor's onboarding run began (flow_id = the run)
 *   paywall_viewed      a signed-in account reached the trial step
 *
 * Everything else is recorded by the server where it happens (signup at
 * account creation, checkout_opened at checkout, trial_activated by the
 * payment webhook) and cannot be claimed from here. Dedup is the database's
 * (unique per flow / per account). Only production hosts are recorded, so a
 * preview or a developer's machine never counts. Always 204: a beacon has no
 * one to tell, and measurement must never surface in the product.
 */
const CLIENT_EVENTS = new Set(["visit", "onboarding_started", "paywall_viewed"]);

export const POST_funnelEvent = publicRoute(async ({ request, principal }) => {
  if (!isFunnelHost(request.headers.get("x-forwarded-host") ?? new URL(request.url).host)) return null;
  let body: Record<string, unknown>;
  try {
    body = await readJson(request);
  } catch {
    return null;
  }
  const event = typeof body.event === "string" && CLIENT_EVENTS.has(body.event) ? body.event : null;
  if (!event) return null;

  if (event === "paywall_viewed") {
    if (!principal) return null;
    await recordFunnel({ event: "paywall_viewed", userId: principal.userId, workspaceId: principal.workspaceId });
    return null;
  }

  const flowId = cleanFlowId(body.flow_id);
  if (!flowId) return null;
  const attr = typeof body.attr === "string" && body.attr.length <= 2048 ? parseEncodedAttribution(body.attr) : null;
  await recordFunnel({ event: event as "visit" | "onboarding_started", flowId, attr });
  return null;
});

/**
 * POST /funnel/meta-reported {id} — the browser sent the Meta pixel event
 * for this trial. Marked once, so another device or a cleared browser never
 * reports the same conversion again. Only the caller's own workspace's row.
 */
export const POST_funnelMetaReported = publicRoute(async ({ request, principal }) => {
  if (!principal) return null;
  let id: unknown;
  try {
    id = (await readJson(request)).id;
  } catch {
    return null;
  }
  if (typeof id !== "string" || !/^[0-9A-Z]{26}$/.test(id)) return null;
  try {
    // Tenant predicate: the caller's own workspace.
    await withService((db) =>
      db.query(
        `update app.funnel_events set meta_reported_at = coalesce(meta_reported_at, now())
          where id = $1 and workspace_id = $2 and event = 'trial_activated'`,
        [id, principal.workspaceId],
      ),
    );
  } catch {
    /* table not migrated yet: nothing to mark */
  }
  return null;
});

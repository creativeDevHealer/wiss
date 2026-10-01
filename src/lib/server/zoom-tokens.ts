import "server-only";
import { withService } from "./db";
import { log } from "./log";
import { getAccessToken } from "./api/integrations";

/**
 * A short-lived token for a meeting owner's own Zoom account, from their Zoom
 * connection. §8.2
 *
 * A ZAK lets a meeting bot sign in as that user when a Zoom meeting refuses
 * guests. Null with no active connection or when Zoom refuses: the bot then
 * joins as a guest, as it would have anyway. Tokens are never logged.
 */
export async function ownerZoomToken(ownerUserId: string, type: "zak", sessionId: string): Promise<string | null> {
  const integration = await withService((db) =>
    // Tenant predicate: the session owner's user id; only their own connection is read.
    db.maybe<{ id: string }>(
      "select id from app.integrations where user_id = $1 and kind = 'zoom' and status = 'active' limit 1",
      [ownerUserId],
    ),
  );
  if (!integration) return null;
  const access = await getAccessToken(integration.id).catch(() => null);
  if (!access || access.kind !== "zoom") {
    log.warn("zoom token: no usable Zoom connection", { session_id: sessionId, type });
    return null;
  }
  try {
    const url = new URL("https://api.zoom.us/v2/users/me/token");
    url.searchParams.set("type", type);
    const res = await fetch(url, { headers: { authorization: `Bearer ${access.token}` }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) {
      log.warn("zoom token refused", { session_id: sessionId, type, status: res.status });
      return null;
    }
    const body = (await res.json().catch(() => null)) as { token?: unknown } | null;
    return typeof body?.token === "string" && body.token ? body.token : null;
  } catch {
    log.warn("zoom token: Zoom unreachable", { session_id: sessionId, type });
    return null;
  }
}

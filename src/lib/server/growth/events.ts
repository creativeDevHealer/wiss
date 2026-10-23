import "server-only";
import { withService } from "../db";
import { log } from "../log";
import type { Attribution } from "../../growth/attribution";

/**
 * Growth-event writes. [growth]
 *
 * Three events are written; everything else the funnel needs already exists
 * in ordinary tables (integrations, sessions, billing_profiles,
 * billing_charges) and is derived at query time by the admin dashboard:
 *
 *   visit            a browser session reached a public page (beacon)
 *   signup           the account's first-touch source, snapshotted once
 *   checkout_opened  a payment page was opened — today this leaves no trace,
 *                    and the provider shows dozens of abandoned sessions
 *
 * Every write is best-effort BY CONSTRUCTION: its own service-pool call,
 * never inside a caller's transaction (a failed insert inside a transaction
 * would poison it), and a failure only logs. Until the growth_events
 * migration runs, the table does not exist and the product must behave
 * exactly as before — measurement is the only thing allowed to be missing.
 */

export type GrowthEvent = "visit" | "signup" | "checkout_opened";

export interface GrowthRecord {
  event: GrowthEvent;
  attr?: Attribution | null;
  userId?: string | null;
  workspaceId?: string | null;
  meta?: Record<string, unknown>;
}

/** `relation does not exist` — the migration has not been applied yet. */
const UNDEFINED_TABLE = "42P01";

export async function recordGrowthEvent(entry: GrowthRecord): Promise<void> {
  const a = entry.attr ?? null;
  try {
    // tenancy: exempt — growth measurement writes its own append-only table; ids come from the caller's resolved principal or a public beacon.
    await withService((db) =>
      db.query(
        `insert into app.growth_events
           (event, visitor_id, user_id, workspace_id,
            source, medium, campaign, content, term, referrer_host, landing_path, meta)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         on conflict do nothing`,
        [
          entry.event,
          a?.visitorId ?? null,
          entry.userId ?? null,
          entry.workspaceId ?? null,
          a?.source ?? null,
          a?.medium ?? null,
          a?.campaign ?? null,
          a?.content ?? null,
          a?.term ?? null,
          a?.referrerHost ?? null,
          a?.landingPath ?? null,
          JSON.stringify(entry.meta ?? {}),
        ],
      ),
    );
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === UNDEFINED_TABLE) {
      // Expected until the migration runs; say so quietly, once per occasion.
      log.debug("growth: events table not migrated yet; event dropped", { event: entry.event });
      return;
    }
    log.warn("growth: event write failed", { event: entry.event, code: code ?? null });
  }
}

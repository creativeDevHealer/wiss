import "server-only";
import type { Db } from "./db";
import { env } from "./env";

/**
 * Feature flags, per workspace. §22.3
 *
 * "Per workspace, for staged rollout of anything touching the pipeline." A flag
 * resolves in three layers:
 *
 *   1. a row in app.feature_flags for (workspace, flag)   — set by an operator
 *   2. FEATURE_FLAGS in the environment ("flag=on,other=off") — deployment-wide
 *   3. the registry default below
 *
 * Operators set rows with `node scripts/ops.mjs flag <workspace> <flag> on|off|default`.
 * Members can read their workspace's rows (RLS, 0041) and nobody writes them
 * through the API.
 *
 * Adding a flag: add it to FLAGS with a default and a sentence saying what it
 * gates, then read it with `isFlagEnabled(db, workspaceId, "…")`. The name
 * type is the registry's keys, so a typo is a compile error rather than a flag
 * that silently reads as its default forever.
 */
export const FLAGS = {
  /**
   * The nightly media-retention sweep acts on this workspace (NFR-047). Off
   * pauses deletion — a legal hold, or an export in progress — without
   * changing the workspace's configured period.
   */
  "retention.media_sweep": { default: true },
} as const satisfies Record<string, { default: boolean }>;

export type FlagName = keyof typeof FLAGS;

export function isFlagName(value: string): value is FlagName {
  return Object.prototype.hasOwnProperty.call(FLAGS, value);
}

/** Parses FEATURE_FLAGS ("a=on,b=off,c=true,d=0"). Unknown values are ignored, not guessed. */
export function parseFlagOverrides(raw: string | undefined): Map<string, boolean> {
  const out = new Map<string, boolean>();
  if (!raw) return out;
  for (const part of raw.split(",")) {
    const [name, value] = part.split("=").map((s) => s?.trim().toLowerCase());
    if (!name || value === undefined) continue;
    if (["on", "true", "1", "yes"].includes(value)) out.set(name, true);
    else if (["off", "false", "0", "no"].includes(value)) out.set(name, false);
  }
  return out;
}

let overrides: Map<string, boolean> | null = null;

/** The value a workspace without its own row gets. */
export function flagDefault(flag: FlagName): boolean {
  overrides ??= parseFlagOverrides(env.featureFlagDefaults);
  return overrides.get(flag) ?? FLAGS[flag].default;
}

const TTL_MS = 30_000;
const cache = new Map<string, { value: boolean; at: number }>();

/**
 * Whether `flag` is on for `workspaceId`. Takes the caller's `Db`: under
 * withUser the read is RLS-bound to the caller's memberships; a worker passes
 * its service connection. Cached for 30 seconds per process, so a flip takes
 * effect within half a minute without a query on every call.
 */
export async function isFlagEnabled(db: Db, workspaceId: string, flag: FlagName): Promise<boolean> {
  const key = `${workspaceId}|${flag}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const row = await db.maybe<{ enabled: boolean }>(
    "select enabled from app.feature_flags where workspace_id = $1 and flag = $2",
    [workspaceId, flag],
  );
  const value = row ? row.enabled : flagDefault(flag);
  cache.set(key, { value, at: Date.now() });
  if (cache.size > 5000) cache.clear();
  return value;
}

/** Every registered flag's value for one workspace. */
export async function flagsFor(db: Db, workspaceId: string): Promise<Record<FlagName, boolean>> {
  const rows = await db.query<{ flag: string; enabled: boolean }>(
    "select flag, enabled from app.feature_flags where workspace_id = $1",
    [workspaceId],
  );
  const set = new Map(rows.rows.map((r) => [r.flag, r.enabled]));
  const out = {} as Record<FlagName, boolean>;
  for (const name of Object.keys(FLAGS) as FlagName[]) out[name] = set.get(name) ?? flagDefault(name);
  return out;
}

/** Drops cached values. Tests, and after an operator write in-process. */
export function clearFlagCache(): void {
  cache.clear();
  overrides = null;
}

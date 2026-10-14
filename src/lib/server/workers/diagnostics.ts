import "server-only";
import { QUEUES } from "../jobs";
import { isUlid } from "../crypto";
import { bakeoffDeadLetter, cutMeeting, purgeBakeoffs, runWindow } from "../diagnostics/bakeoff";
import { purgeLiveCaptures } from "../diagnostics/live-capture";
import type { Handler, HandlerMap } from "./types";

/**
 * Operator diagnostics: the recogniser bake-off and the retention of what it
 * and the live-snapshot capture keep. docs/runbooks.md
 *
 * Neither maps a dead letter to a session failure code: these jobs read a
 * meeting, they never change it, and a bake-off that gives up says so on its
 * own run (bakeoffDeadLetter).
 */

const bakeoff: Handler = async (payload) => {
  const { run_id, window_id, session_id, workspace_id } = payload as Record<string, unknown>;
  if (!isUlid(run_id) || !isUlid(session_id) || !isUlid(workspace_id)) return { skipped: "malformed" };
  if (window_id !== undefined) {
    if (!isUlid(window_id)) return { skipped: "malformed" };
    return runWindow({ run_id, window_id, session_id, workspace_id });
  }
  return cutMeeting({ run_id, session_id, workspace_id });
};

/** Hourly: snapshots and bake-off runs past their retention, objects first. */
const purge: Handler = async () => ({
  live: await purgeLiveCaptures(),
  bakeoff: await purgeBakeoffs(),
});

export const diagnosticsHandlers: HandlerMap = {
  [QUEUES.opsAsrBakeoff]: { run: bakeoff, onDeadLetter: (payload, err) => bakeoffDeadLetter(payload, err) },
  [QUEUES.diagnosticsPurge]: { run: purge },
};

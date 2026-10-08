import type { JobRow } from "../jobs";
import type { FailureCode } from "../problem";

export interface Payload {
  session_id?: string;
  workspace_id?: string;
  [key: string]: unknown;
}

export type Handler = (payload: Payload, job: JobRow) => Promise<unknown>;

/**
 * A queue's handler, the session failure code its dead letters map to, and
 * anything else a dead letter must settle (a delivery row, say). §17.4
 */
export type HandlerMap = Record<
  string,
  { run: Handler; deadLetterCode?: FailureCode; onDeadLetter?: (payload: Payload, err: unknown) => Promise<void> }
>;

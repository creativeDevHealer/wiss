import type { JobRow } from "../jobs";
import type { FailureCode } from "../problem";

export interface Payload {
  session_id?: string;
  workspace_id?: string;
  [key: string]: unknown;
}

export type Handler = (payload: Payload, job: JobRow) => Promise<unknown>;

/** A queue's handler and the session failure code its dead letters map to. §17.4 */
export type HandlerMap = Record<string, { run: Handler; deadLetterCode?: FailureCode }>;

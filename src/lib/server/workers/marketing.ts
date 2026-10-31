import "server-only";
import { QUEUES } from "../jobs";
import { failMetaConversion, sendMetaConversion } from "../metaCapi";
import type { HandlerMap } from "./types";

/**
 * marketing.meta_capi — one consented conversion to Meta. [growth]
 *
 * No session to fail: a dead letter is recorded on the conversion's own row
 * as failed, so it never looks queued.
 */
export const marketingHandlers: HandlerMap = {
  [QUEUES.metaCapi]: {
    run: async (payload) => {
      const id = typeof payload.capi_event === "string" ? payload.capi_event : null;
      return id ? sendMetaConversion(id) : "missing";
    },
    onDeadLetter: async (payload) => {
      if (typeof payload.capi_event === "string") await failMetaConversion(payload.capi_event);
    },
  },
};

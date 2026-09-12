import "server-only";

/**
 * The assistant channel's in-process hub. §12.1
 *
 * Transport, and why it is not the WebSocket §12.1 specifies: Next.js route
 * handlers cannot upgrade a connection. The same protocol runs as
 * server-sent events for server → client (GET /sessions/:id/assistant/stream:
 * ready, partial, final, suggestion, interim_summary, state, error) plus plain
 * POSTs for client → server (POST /sessions/:id/assistant/events: window,
 * help_now, summarise_now, feedback, mute_suggestions, speaking). Message
 * names and payloads follow §12.1; only the framing differs.
 *
 * This hub fans events out to the SSE streams open on *this* instance. It is
 * an accelerator, not the source of truth: every suggestion is persisted in
 * app.suggestions and each stream also catches up from there, so a POST that
 * lands on one instance reaches a stream held open on another a few seconds
 * later instead of never. Nothing in capture depends on any of it — the
 * channel is advisory (§12.1), and losing it loses suggestions, not the
 * transcript.
 */

export type AssistantEventType =
  | "ready"
  | "partial"
  | "final"
  | "suggestion"
  | "interim_summary"
  | "state"
  | "error";

export interface AssistantEvent {
  type: AssistantEventType;
  /** SSE id. Suggestions use their row id, so a reconnect cannot duplicate one. */
  id?: string;
  data: Record<string, unknown>;
}

type Listener = (event: AssistantEvent) => void;

/** Per-session, per-instance ephemera. Rate limits are NOT kept here — see pipeline.ts. */
export interface SessionRuntime {
  muted: boolean;
  /** The owner's continuous speaking time as last reported by their client. §12.4 */
  speakingMs: number;
  speakingReportedAt: number;
  /** When the classifier last ran for this session, to bound its cost. */
  lastClassifiedAt: number;
  /** A generation is in flight; a second one would break the cooldown. */
  generating: boolean;
  /** The end of the last segment relayed as `final`, so tabs do not echo each other. */
  lastFinalEndMs: number;
  touchedAt: number;
}

interface Hub {
  listeners: Map<string, Set<Listener>>;
  runtime: Map<string, SessionRuntime>;
}

// On globalThis so a dev-server hot reload does not orphan open streams.
const hub: Hub = ((globalThis as { __wissAssistantHub?: Hub }).__wissAssistantHub ??= {
  listeners: new Map(),
  runtime: new Map(),
});

const IDLE_MS = 2 * 60 * 60 * 1000;

export function subscribe(sessionId: string, listener: Listener): () => void {
  let set = hub.listeners.get(sessionId);
  if (!set) {
    set = new Set();
    hub.listeners.set(sessionId, set);
  }
  set.add(listener);
  return () => {
    const current = hub.listeners.get(sessionId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) hub.listeners.delete(sessionId);
  };
}

/** Delivers to every stream open for the session on this instance. */
export function publish(sessionId: string, event: AssistantEvent): number {
  const set = hub.listeners.get(sessionId);
  if (!set) return 0;
  for (const listener of set) {
    try {
      listener(event);
    } catch {
      /* a closed stream; its own cleanup removes it */
    }
  }
  return set.size;
}

export function runtime(sessionId: string): SessionRuntime {
  const now = Date.now();
  let rt = hub.runtime.get(sessionId);
  if (!rt) {
    rt = {
      muted: false,
      speakingMs: 0,
      speakingReportedAt: 0,
      lastClassifiedAt: 0,
      generating: false,
      lastFinalEndMs: -1,
      touchedAt: now,
    };
    hub.runtime.set(sessionId, rt);
    // Opportunistic sweep, so a long-lived process does not keep every meeting.
    if (hub.runtime.size > 500) {
      for (const [id, r] of hub.runtime) if (now - r.touchedAt > IDLE_MS) hub.runtime.delete(id);
    }
  }
  rt.touchedAt = now;
  return rt;
}

/** Speaking time still believed current: a report older than 5 s is stale. */
export function currentSpeakingMs(rt: SessionRuntime, now = Date.now()): number {
  return now - rt.speakingReportedAt > 5_000 ? 0 : rt.speakingMs;
}

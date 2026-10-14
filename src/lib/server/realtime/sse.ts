import "server-only";
import { withUser } from "../db";
import { problem } from "../problem";
import type { Principal } from "../auth";
import { runtime, subscribe, type AssistantEvent } from "./hub";
import { describeContext, isLive, loadContext } from "./pipeline";

/**
 * GET /sessions/:id/assistant/stream — the server → client half of §12.1 as
 * server-sent events. See hub.ts for why this is SSE and not a WebSocket.
 *
 * On open the session is re-verified against RLS as the caller (loadContext)
 * and must be writable and entitled; a refusal is an ordinary RFC 9457
 * response, which EventSource reports as an error without retrying.
 *
 * While open, the stream:
 *   - forwards hub events published on this instance (suggestion, final,
 *     interim_summary, state);
 *   - every few seconds re-reads, as the caller, the session's status and any
 *     suggestion rows newer than it has sent — which both re-checks access
 *     (a revoked share ends the stream) and catches suggestions produced on
 *     another instance;
 *   - ends itself after four and a half minutes. EventSource reconnects on
 *     its own; a bounded lifetime keeps a stream from outliving a serverless
 *     invocation silently, and every reconnect re-verifies access. It ends
 *     short of the route's 300 s maxDuration: at exactly five minutes the host
 *     killed it first ("Task timed out after 300 seconds", 2026-10-14).
 */

const HEARTBEAT_MS = 15_000;
const CATCHUP_MS = 4_000;
const LIFETIME_MS = 270_000;

interface SuggestionRow {
  id: string;
  trigger: string;
  text: string;
  rationale: string | null;
  source_document: string | null;
  latency_ms: number | null;
  window_start_ms: number | null;
  window_end_ms: number | null;
  shown_at: Date;
}

export async function openAssistantStream(principal: Principal, sessionId: string, request: Request): Promise<Response> {
  const ctx = await loadContext(principal, sessionId);
  if (!ctx.canWrite) {
    throw problem.forbidden("Only the meeting's owner can use its private assistant.");
  }
  if (!ctx.entitled.assistant) throw problem.planRequired("assistant");

  const encoder = new TextEncoder();
  // Suggestions from the last minute are replayed on (re)connect; the client
  // de-duplicates by id, so a reconnect loses nothing and repeats nothing.
  let since = new Date(Date.now() - 60_000).toISOString();
  let lastStatus = ctx.session.status;
  let lastEnabled = ctx.session.assistant_enabled;
  const sentSuggestions = new Set<string>();
  let cleanup: () => void = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const write = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          cleanup();
        }
      };
      const send = (event: AssistantEvent) => {
        if (event.type === "suggestion" && event.id) {
          if (sentSuggestions.has(event.id)) return;
          sentSuggestions.add(event.id);
        }
        write(`${event.id ? `id: ${event.id}\n` : ""}event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`);
      };

      write("retry: 3000\n\n");
      send({ type: "ready", data: describeContext(ctx, runtime(sessionId).muted) });

      const unsubscribe = subscribe(sessionId, send);
      const heartbeat = setInterval(() => write(`: ping ${Date.now()}\n\n`), HEARTBEAT_MS);
      let polling = false;
      const catchup = setInterval(() => {
        if (polling || closed) return;
        polling = true;
        void poll().finally(() => {
          polling = false;
        });
      }, CATCHUP_MS);
      const lifetime = setTimeout(() => cleanup(), LIFETIME_MS);

      async function poll() {
        try {
          const state = await withUser(principal.userId, async (db) => {
            const s = await db.maybe<{ status: string; assistant_enabled: boolean; writable: boolean; owner_user_id: string }>(
              `select status::text as status, assistant_enabled, owner_user_id,
                      id in (select app.writable_session_ids()) as writable
                 from app.sessions where id = $1`,
              [sessionId],
            );
            if (!s || s.owner_user_id !== principal.userId || !s.writable) return null;
            const rows = await db.query<SuggestionRow>(
              `select g.id, g.trigger::text as trigger, g.text, g.rationale, d.filename as source_document,
                      g.latency_ms, g.window_start_ms, g.window_end_ms, g.shown_at
                 from app.suggestions g
                 left join app.kb_documents d on d.id = g.kb_document_id
                where g.session_id = $1 and g.shown_at > $2::timestamptz
                order by g.shown_at limit 20`,
              [sessionId, since],
            );
            return { s, rows: rows.rows };
          });
          if (!state) {
            send({ type: "error", data: { code: "forbidden", recoverable: false } });
            cleanup();
            return;
          }
          for (const r of state.rows) {
            const shownAt = new Date(r.shown_at).toISOString();
            if (shownAt > since) since = shownAt;
            send({
              type: "suggestion",
              id: r.id,
              data: {
                id: r.id,
                trigger: r.trigger,
                text: r.text,
                rationale: r.rationale ?? "",
                source_document: r.source_document,
                latency_ms: r.latency_ms ?? 0,
                window: [r.window_start_ms ?? 0, r.window_end_ms ?? 0],
                shown_at: shownAt,
              },
            });
          }
          if (state.s.assistant_enabled !== lastEnabled || state.s.status !== lastStatus) {
            lastEnabled = state.s.assistant_enabled;
            lastStatus = state.s.status;
            send({ type: "state", data: { assistant_enabled: lastEnabled, status: lastStatus } });
          }
          if (!isLive(state.s.status)) {
            send({ type: "error", data: { code: "session_ended", recoverable: false, status: state.s.status } });
            cleanup();
          }
        } catch {
          /* a transient read failure; the next tick tries again */
        }
      }

      cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        clearInterval(catchup);
        clearTimeout(lifetime);
        unsubscribe();
        try {
          controller.close();
        } catch {
          /* already closed by the client */
        }
      };
      request.signal.addEventListener("abort", () => cleanup());
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      // Proxies that buffer (nginx) would hold events until the stream ends.
      "x-accel-buffering": "no",
    },
  });
}

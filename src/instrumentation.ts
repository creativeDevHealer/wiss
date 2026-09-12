/**
 * OpenTelemetry. §19.1
 *
 * Next.js calls `register()` once per server instance, before it serves a
 * request. On the Node runtime this starts the OpenTelemetry SDK through
 * @vercel/otel, which:
 *
 *   * traces every route handler and server render Next instruments itself;
 *   * exports over OTLP/HTTP to OTEL_EXPORTER_OTLP_ENDPOINT when that is set
 *     (and to Vercel's collector when deployed there), and otherwise keeps
 *     spans in-process — log lines still carry their trace ids (log.ts);
 *   * takes the service name from OTEL_SERVICE_NAME, falling back to the one
 *     given here.
 *
 * Job runs get their own spans, with session_id and workspace_id attributes,
 * in workers/index.ts through metrics.traceJob.
 *
 * This file reads process.env directly, the one place outside env.ts that
 * does: the instrumentation hook is compiled outside the server-components
 * layer, where env.ts's `server-only` import is not available, and the two
 * variables it reads are Next's runtime discriminator and NODE_ENV — not
 * configuration. Everything else is read by @vercel/otel from the standard
 * OTEL_* variables, which env.ts declares for /health.
 */
export async function register(): Promise<void> {
  // The edge runtime (middleware) cannot run the Node SDK; traces begin at the Node server.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { registerOTel } = await import("@vercel/otel");
  registerOTel({
    serviceName: "wiss-app",
    attributes: {
      "deployment.environment": process.env.NODE_ENV ?? "development",
    },
  });
}

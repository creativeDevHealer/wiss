import "server-only";

/** Read-only preview of the published catalogue, never a stored price list. */
export async function readPublicPlanPreview(): Promise<Response> {
  try {
    const response = await fetch("https://app.wiss.co.il/api/v1/plans", {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error("Catalogue unavailable");
    const body = await response.json();
    if (!Array.isArray(body.data) || body.data.length === 0 ||
        !body.data.every((plan: { code?: unknown; price_unavailable?: unknown }) =>
          typeof plan.code === "string" && typeof plan.price_unavailable === "boolean")) {
      throw new Error("Invalid catalogue");
    }
    return Response.json(body, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ code: "plans_unavailable" }, { status: 503 });
  }
}

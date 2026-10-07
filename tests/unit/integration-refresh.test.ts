import { test } from "node:test";
import assert from "node:assert/strict";
import { refreshRejected, wrongClient } from "../../src/lib/server/api/integrations";

const google = (error: string, description = "Unauthorized") => JSON.stringify({ error, error_description: description });

test("a refresh token issued to another OAuth client is tried with the previous client", () => {
  assert.equal(wrongClient(400, google("unauthorized_client")), true);
  assert.equal(wrongClient(401, google("unauthorized_client")), true);
});

test("this deployment's own bad credential is not mistaken for another client's token", () => {
  // invalid_client is a wrong secret in Vercel: falling through to an older
  // client, or revoking every connection, would hide the real fault.
  assert.equal(wrongClient(401, google("invalid_client")), false);
  assert.equal(refreshRejected("google_calendar", 401, google("invalid_client")), false);
});

test("a token no client accepts marks the connection for reconnecting rather than failing silently", () => {
  assert.equal(refreshRejected("google_calendar", 400, google("unauthorized_client")), true);
  assert.equal(refreshRejected("google_calendar", 400, google("invalid_grant", "Token has been expired or revoked.")), true);
});

test("transient and unparseable failures leave the connection active", () => {
  assert.equal(refreshRejected("google_calendar", 500, google("internal_failure")), false);
  assert.equal(refreshRejected("google_calendar", 503, "Service Unavailable"), false);
  assert.equal(wrongClient(400, "<html>bad gateway</html>"), false);
  assert.equal(refreshRejected("google_calendar", 400, "<html>bad gateway</html>"), false);
});

test("Zoom's own wording for a dead token still counts", () => {
  assert.equal(refreshRejected("zoom", 400, JSON.stringify({ reason: "Invalid Token!", error: "invalid_request" })), true);
  assert.equal(refreshRejected("microsoft", 400, JSON.stringify({ reason: "Invalid Token!", error: "invalid_request" })), false);
});

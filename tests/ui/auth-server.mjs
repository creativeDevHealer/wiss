import { createServer } from "node:http";
import { SignJWT } from "jose";

const user = { id: "00000000-0000-4000-8000-000000000001", email: "assistant@example.test", factors: [] };
const token = await new SignJWT({ role: "authenticated", aal: "aal1", amr: [], email: user.email })
  .setProtectedHeader({ alg: "HS256" })
  .setSubject(user.id)
  .setIssuedAt()
  .setExpirationTime("1h")
  .sign(new TextEncoder().encode("isolated-ui-test-not-a-production-secret"));
const session = {
  access_token: token,
  refresh_token: "ui-test-refresh-token",
  expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  token_type: "bearer",
  user,
};

createServer((request, response) => {
  if (request.url === "/meeting-chat") {
    response.setHeader("Content-Type", "text/html");
    return response.end('<a href="http://127.0.0.1:4350/live/assistant-ui-test/float" target="_blank" rel="noopener">Meeting assistant</a>');
  }
  response.setHeader("Content-Type", "application/json");
  if (request.url === "/health") return response.end('{"ok":true}');
  if (request.url === "/test-session") return response.end(JSON.stringify(session));
  if (request.url === "/auth/v1/user" && request.headers.authorization === `Bearer ${token}`) {
    return response.end(JSON.stringify(user));
  }
  response.statusCode = 401;
  response.end('{"message":"Unauthenticated test request"}');
}).listen(4351, "127.0.0.1");

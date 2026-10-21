import "./env/attendee-bot";
import { test } from "node:test";
import assert from "node:assert/strict";
import { downloadArtifact, openRecording } from "../../src/lib/server/adapters/artifact";
import { artifactTransport } from "../../src/lib/server/adapters/artifact-http";

test("a finalizing provider URL is fetched afresh and its later recording remains readable", async () => {
  const realFetch = artifactTransport.fetch;
  let ready = false;
  const audio = Buffer.from("completed recording bytes");
  artifactTransport.fetch = async (_input, init) => {
    // Simulate a stale cached response from before the object was finalized.
    const fresh = init?.cache === "no-store" && new Headers(init.headers).get("cache-control") === "no-cache";
    const bytes = ready && fresh ? audio : Buffer.alloc(0);
    assert.ok(init?.signal, "download must remain time bounded");
    assert.equal(new Headers(init?.headers).get("authorization"), null);
    return new Response(bytes, { headers: { "content-length": String(bytes.length) } });
  };
  try {
    await assert.rejects(openRecording(await downloadArtifact("https://recording.example.test/meeting"), "audio", "test", "skribby"), /empty recording/);
    ready = true;
    const recording = await openRecording(await downloadArtifact("https://recording.example.test/meeting"), "audio", "test", "skribby");
    assert.equal(recording.bytes, audio.length);
    assert.deepEqual(Buffer.from(await new Response(recording.stream).arrayBuffer()), audio);
  } finally {
    artifactTransport.fetch = realFetch;
  }
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { JobStore, validateInput, publicJob } from "../store.mjs";
import { createApi } from "../api.mjs";
import { EmptyMeetingTimer, RecorderRunner } from "../runner.mjs";
import { pruneMedia } from "../retention.mjs";

const ID = "01M35E3HG60SF00ZGATDHT82YQ";
const SECOND = "01M35E3HG60SF00ZGATDHT82YR";
const input = { joinUrl: "https://meet.google.com/abc-defg-hij", displayName: "Wiss Notetaker (recording)", recordVideo: true, joinMessage: "Recording with consent." };

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "wiss-recorder-test-"));
  const store = new JobStore(dir);
  await store.load();
  const runner = new RecorderRunner(store, { minFreeBytes: 0 });
  let starts = 0;
  runner.start = job => { starts++; runner.active = { job }; };
  const key = "test-key-".repeat(8);
  const server = createApi({ store, runner, apiKey: key });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }); });
  const request = (suffix = "", init = {}, id = ID) => fetch(`http://127.0.0.1:${server.address().port}/v1/bots/${id}${suffix}`, { ...init, headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...init.headers } });
  const put = (data = input, id = ID) => request("", { method: "PUT", body: JSON.stringify(data) }, id);
  return { store, runner, put, request, starts: () => starts };
}

test("only canonical Google Meet HTTPS URLs and bounded inputs are accepted", () => {
  assert.equal(validateInput({ ...input, joinUrl: `${input.joinUrl}?authuser=1` }).joinUrl, input.joinUrl);
  for (const joinUrl of ["http://meet.google.com/abc-defg-hij", "https://meet.google.com.evil.test/abc-defg-hij", "https://user@meet.google.com/abc-defg-hij", "https://meet.google.com:444/abc-defg-hij", "http://169.254.169.254", "https://meet.google.com/"]) assert.throws(() => validateInput({ ...input, joinUrl }));
  for (const patch of [{ recordVideo: "true" }, { displayName: "" }, { displayName: "a\nb" }, { joinMessage: "a".repeat(4001) }]) assert.throws(() => validateInput({ ...input, ...patch }));
  assert.equal(publicJob({ ...input, id: ID }).joinUrl, undefined);
});

test("authentication, idempotent concurrent creates, capacity and stop", async t => {
  const f = await fixture(t);
  assert.equal((await f.request("", { headers: { authorization: "wrong" } })).status, 401);
  const first = await f.put();
  assert.equal(first.status, 201);
  const copies = await Promise.all([f.put(), f.put(), f.put()]);
  assert.deepEqual(copies.map(r => r.status), [200, 200, 200]);
  assert.equal(f.starts(), 1);
  assert.equal((await f.put({ ...input, recordVideo: false })).status, 409);
  assert.equal((await f.put(input, SECOND)).status, 429);
  assert.equal((await f.request("/recording")).status, 202);
  assert.equal((await f.request("/leave", { method: "POST" })).status, 200);
  assert.equal(f.store.get(ID).stopRequested, true);
  assert.equal((await f.request("/leave", { method: "POST" })).status, 200);
});

test("simultaneous different creates cannot mix two meetings on one audio sink", async t => {
  const f = await fixture(t);
  const results = await Promise.all([f.put(), f.put(input, SECOND)]);
  assert.deepEqual(results.map(r => r.status).sort(), [201, 429]);
  assert.equal(f.starts(), 1);
});

test("failed durable reservation never creates a ghost bot on retry", async t => {
  const f = await fixture(t);
  t.mock.method(f.store, "write", async () => { throw new Error("disk failure"); });
  assert.equal((await f.put()).status, 500);
  assert.equal((await f.put()).status, 500);
  assert.equal(f.store.jobs.has(ID), false);
  assert.equal(f.starts(), 0);
});

test("recording readiness and bounded JSON uploads", async t => {
  const f = await fixture(t);
  await f.put();
  const job = f.store.get(ID);
  job.recording = { state: "none" };
  assert.equal((await f.request("/recording")).status, 410);
  await writeFile(path.join(f.store.directory(ID), "recording.mp4"), Buffer.from("video-fixture"));
  job.recording = { state: "ready" };
  const recording = await f.request("/recording");
  assert.equal(recording.headers.get("content-type"), "video/mp4");
  assert.equal(await recording.text(), "video-fixture");
  assert.equal((await f.request("/announce", { method: "POST", body: JSON.stringify({ text: "a".repeat(17000) }) })).status, 413);
  assert.equal((await f.request("/announce", { method: "POST", body: "{" })).status, 400);
});

test("serialized metadata persists the final update and restart does not create another bot", async t => {
  const f = await fixture(t);
  await f.put();
  const job = f.store.get(ID);
  const first = f.store.save({ ...job, state: "waiting_room" });
  const second = f.store.save({ ...job, state: "capturing", startedAt: new Date().toISOString() });
  await Promise.all([first, second]);
  const reloaded = new JobStore(f.store.root);
  await reloaded.load();
  assert.equal(reloaded.get(ID).state, "capturing");
  const runner = new RecorderRunner(reloaded, {});
  await runner.recover();
  assert.equal(reloaded.get(ID).state, "failed");
  assert.equal(reloaded.get(ID).errorCode, "recorder_restarted");
  assert.equal(runner.active, null);
});

test("auto-leave requires a continuous verified total of only the bot", () => {
  const timer = new EmptyMeetingTimer(60);
  assert.equal(timer.update(null, 0), false);
  assert.equal(timer.update(2, 60000), false);
  assert.equal(timer.update(1, 70000), false);
  assert.equal(timer.update(null, 129000), false);
  assert.equal(timer.update(1, 130000), false);
  assert.equal(timer.update(1, 189000), false);
  assert.equal(timer.update(1, 190000), true);
  assert.equal(timer.update(2, 191000), false);
});

test("retention removes only ended job media and leaves idempotency metadata", async t => {
  const f = await fixture(t);
  await f.put();
  const job = f.store.get(ID);
  await writeFile(path.join(f.store.directory(ID), "recording.mp4"), "video");
  job.recording = { state: "ready" };
  job.endedAt = new Date(Date.now() - 73 * 3600000).toISOString();
  await pruneMedia(f.store, 72);
  assert.equal((await f.store.recordingFile(job)).bytes, 5, "active media is retained regardless of timestamps");
  job.state = "done";
  await pruneMedia(f.store, 72);
  assert.equal(job.recording.expired, true);
  await assert.rejects(f.store.recordingFile(job));
  const restored = new JobStore(f.store.root);
  await restored.load();
  assert.equal(restored.get(ID).state, "done");
  assert.equal((await f.put()).status, 200);
});

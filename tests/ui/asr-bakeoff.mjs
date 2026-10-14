// Isolated browser check of the bake-off review page (/ops/asr-bakeoff/[run]):
// the real page and component, bundled with esbuild and served with a fixture
// API from this process. No dev server, no database, no production request.
//   node tests/ui/asr-bakeoff.mjs
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";
import { createServer } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import assert from "node:assert/strict";

const output = ".data/asr-bakeoff-ui";
mkdirSync(output, { recursive: true });
const RUN = "01JRUNTESTRUNTESTRUNTEST00";
const KEY = "ui-test-operator-key";

const compiled = await build({
  entryPoints: ["tests/ui/asr-bakeoff-entry.tsx"], bundle: true, write: false, platform: "browser", format: "esm", jsx: "automatic",
  target: "es2022", define: { "process.env.NODE_ENV": '"development"', "process.env": "{}" },
  tsconfig: "tsconfig.json",
});

// The app's own stylesheet, compiled here: Tailwind scans the sources as the build does.
const css = (await postcss([tailwind()]).process(readFileSync("src/app/globals.css", "utf8"), { from: "src/app/globals.css" })).css;

/** One second of a 440 Hz tone, as the window audio. */
function wav() {
  const rate = 8000, samples = rate, data = Buffer.alloc(samples * 2), header = Buffer.alloc(44);
  for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 4000), i * 2);
  header.write("RIFF", 0); header.writeUInt32LE(36 + data.length, 4); header.write("WAVE", 8); header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const engines = { A: "openai:gpt-4o-transcribe", B: "stored:live", C: "elevenlabs:scribe_v2" };
const calls = [];
const window = (reveal) => ({
  id: "01JWINDOWTESTWINDOWTEST000", session_id: "01JSESSIONTESTSESSIONTEST0", meeting_started_at: "2026-10-12T08:00:00Z",
  seq: 1, start_ms: 61_000, end_ms: 241_000, speech_ratio: 0.91, audio_url: "/audio.wav", reference_text: null,
  outputs: [
    { label: "A", status: "ok", text: "שלום לכולם, נעבור על ההצעה של הלקוח ב-Zoom." },
    { label: "B", status: "ok", text: "שלום לכולם. נעבור. על ההצעה. של הלקוח בזום." },
    { label: "C", status: "empty", text: null },
  ].map((o) => (reveal ? { ...o, engine: engines[o.label], engine_label: engines[o.label], new_processor: o.label === "C", latency_ms: 4200, cost_usd: 0.018 } : o)),
  ratings: {},
  ...(reveal ? { metrics: { similarity: [{ a: engines.A, b: engines.B, word: 0.7, char: 0.9 }], reference_scores: null } } : {}),
});

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  let body = "";
  for await (const chunk of req) body += chunk;
  if (url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><html lang="en" class="light"><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`);
    return;
  }
  if (url.pathname === "/app.js") {
    res.writeHead(200, { "content-type": "text/javascript" });
    res.end(compiled.outputFiles[0].text);
    return;
  }
  if (url.pathname === "/app.css") {
    res.writeHead(200, { "content-type": "text/css" });
    res.end(css);
    return;
  }
  if (url.pathname === "/audio.wav") {
    res.writeHead(200, { "content-type": "audio/wav" });
    res.end(wav());
    return;
  }
  if (url.pathname.startsWith(`/api/v1/ops/asr-bakeoff/${RUN}`)) {
    calls.push({ method: req.method, path: url.pathname + url.search, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
    if (req.headers.authorization !== `Bearer ${KEY}`) {
      res.writeHead(401, { "content-type": "application/problem+json" });
      res.end(JSON.stringify({ code: "unauthenticated", detail: "Operator credential required." }));
      return;
    }
    const reveal = url.searchParams.get("reveal") === "1";
    let answer = {};
    if (req.method === "GET") {
      answer = {
        run_id: RUN, revealed: reveal, expires_at: "2026-10-29T00:00:00Z",
        meetings: [{ session_id: "01JSESSIONTESTSESSIONTEST0", status: "done", detail: null }],
        windows: [window(reveal)],
        ...(reveal ? {
          summary: [{ engine: engines.A, label: "OpenAI gpt-4o-transcribe (ASR_MODEL)", new_processor: false, windows_ok: 1, windows_failed: 0, windows_skipped: 0,
            errors: [], mean_rating: 4, ratings: 1, best_picks: 1, wer: null, cer: null, latin_recall: null, mean_word_similarity_to_others: 0.7,
            mean_latency_ms: 4200, cost_usd: 0.018 }],
          notes: ["Costs are list-price estimates per audio minute."],
        } : {}),
      };
    } else if (url.pathname.endsWith("/ratings")) answer = { saved: 3 };
    else if (url.pathname.endsWith("/reference")) answer = { window_id: "01JWINDOWTESTWINDOWTEST000", reference: true };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(answer));
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  // Anything but this process is a leak.
  await page.route("**/*", (route) => (route.request().url().startsWith(base) ? route.continue() : route.abort()));
  await page.goto(base);
  await expect(page.getByRole("heading", { name: "Transcription bake-off" })).toBeVisible();

  // A wrong key is said as such.
  await page.getByLabel("Operator key").fill("wrong");
  await page.getByRole("button", { name: "Load the windows" }).click();
  await expect(page.getByRole("alert")).toHaveText("Wrong operator key.");

  await page.getByLabel("Operator key").fill(KEY);
  await page.getByLabel("Your name or initials").fill("JB");
  await page.getByRole("button", { name: "Load the windows" }).click();
  await expect(page.getByRole("heading", { name: "Window 1 · 1:01–4:01" })).toBeVisible();
  // Blind: letters and text, no engine names.
  await expect(page.getByText("OpenAI")).toHaveCount(0);
  await expect(page.getByText("(no speech)")).toBeVisible();
  assert.equal(await page.locator("audio").getAttribute("src"), "/audio.wav");
  assert.equal(await page.locator('p[lang="he"]').first().getAttribute("dir"), "rtl");
  await page.screenshot({ path: `${output}/blind.png`, fullPage: true });

  await page.getByRole("group", { name: "Rating for A" }).getByLabel("4").check();
  await page.getByRole("group", { name: "Rating for B" }).getByLabel("2").check();
  await page.getByRole("group", { name: "Rating for A" }).getByLabel("best").check();
  await page.getByRole("button", { name: "Save ratings" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Ratings saved." })).toBeVisible();
  const rated = calls.find((c) => c.path.endsWith("/ratings"));
  assert.deepEqual(rated.body, { window_id: "01JWINDOWTESTWINDOWTEST000", rater: "JB", ratings: { A: 4, B: 2 }, best: "A" });

  await page.getByText("Reference text (corrected transcript of this window)").click();
  await page.getByLabel("Reference text for window 1").fill("שלום לכולם, נעבור על ההצעה של הלקוח ב-Zoom.");
  await page.getByRole("button", { name: "Save reference" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Reference saved." })).toBeVisible();
  assert.equal(calls.find((c) => c.path.endsWith("/reference")).method, "PUT");

  await page.getByRole("button", { name: "Reveal the engines" }).click();
  await expect(page.getByRole("heading", { name: "Engines" })).toBeVisible();
  await expect(page.getByText("new data processor").first()).toBeVisible();
  assert.ok(calls.some((c) => c.path.endsWith("?reveal=1")));
  await page.screenshot({ path: `${output}/revealed.png`, fullPage: true });

  // No horizontal page scroll at phone width (the engine table scrolls in its own box).
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 0, `page scrolls sideways by ${overflow}px`);
  assert.ok(calls.every((c) => c.auth === `Bearer ${KEY}` || c.auth === "Bearer wrong"));
  assert.deepEqual(errors, []);
  console.log(`asr-bakeoff UI: ok (${calls.length} API calls); screenshots in ${output}/`);
} finally {
  await browser.close();
  server.close();
}

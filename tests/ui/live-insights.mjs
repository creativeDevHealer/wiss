// Real meeting page and polling hook; isolated fixtures, no production requests.
// Run with the app's dev server: node tests/ui/live-insights.mjs
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";
import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import assert from "node:assert/strict";

const dev = process.env.UI_DEV_URL || "http://127.0.0.1:3000";
const output = ".data/live-insights-ui";
mkdirSync(output, { recursive: true });
const compiled = await build({
  entryPoints: ["tests/ui/meeting-detail-entry.tsx"], bundle: true, write: false,
  platform: "browser", format: "esm", jsx: "automatic",
  define: { "process.env.NODE_ENV": '"development"', "process.env": "{}" },
  plugins: [{ name: "isolated-live-insights", setup(build) {
    build.onResolve({ filter: /\.module\.css$/ }, ({ path }) => ({ path, namespace: "css-module" }));
    build.onLoad({ filter: /.*/, namespace: "css-module" }, () => ({ loader: "js", contents: "export default new Proxy({}, { get: (_, key) => String(key) });" }));
    build.onResolve({ filter: /^next\/(link|navigation)$/ }, ({ path }) => ({ path, namespace: "mock" }));
    build.onResolve({ filter: /^@\/lib\/store$/ }, () => ({ path: "store", namespace: "mock" }));
    build.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ loader: "js", resolveDir: process.cwd(), contents:
      path === "next/link" ? "import React from 'react'; export default function Link({href,children,...props}) { return React.createElement('a',{href,...props},children) }" :
      path === "next/navigation" ? "export const useRouter=()=>({push:()=>{}}); export const usePathname=()=>'/meetings/meeting-ui-test';" : `
        import { meetingFixture } from './tests/ui/meeting-detail-fixture';
        import { liveInsights } from './src/lib/live-insights';
        window.testLive = JSON.parse(sessionStorage.getItem('live-fixture') || 'null') || {
          segments: [], status: 'capturing', started_at: new Date(Date.now()-720000).toISOString(),
          ended_at: null, replace: true, fail: false, metrics: true
        };
        window.noteRequests = 0;
        const store = { signedIn:true, user:{id:'owner-test',displayName:'Owner'}, theme:'light', refreshSessions:async()=>{}, set:()=>{} };
        export const useStore=()=>store;
        export const API='/api/v1';
        export class ApiError extends Error { constructor(code='',meta={}){ super(code); this.code=code; this.meta=meta; } }
        export async function api(path, options={}) {
          const f=window.testLive;
          if(path.includes('?include=utterances')) {
            const detail=meetingFixture(f.status==='ready'?'audio':'live');
            detail.session.status=f.status;
            detail.session.started_at=f.started_at;
            detail.session.saving_recording=f.status==='capturing' && !!(f.leave_requested_at || f.provider_completed_at);
            return detail;
          }
          if(path==='/folders'||path==='/tags'||path.endsWith('/shares')) return {data:[]};
          if(path.includes('/live?after_ms=')) {
            if(f.fail) throw new Error('offline');
            return {status:f.status, replace:f.replace, segments:f.segments.slice(-400),
              ...(f.metrics ? {insights:liveInsights(f.segments,f)} : {})};
          }
          if(path.endsWith('/assistant/notes')) return {notes:null,updating:false};
          if(path.endsWith('/assistant/events')) {
            window.noteRequests++;
            return {notes:{summary:'The team reviewed the next steps.',key_points:[],decisions:[],action_items:[],open_questions:[],as_of_ms:60000,updated_at:new Date().toISOString(),revision:1},updating:false};
          }
          if(path.endsWith('/silences')) return {status:'ready',silences:[]};
          throw new Error('Unexpected fixture request: '+path);
        }
      ` }));
  } }],
});

const browser = await chromium.launch({ channel: "chromium", headless: true });
let server;
try {
  const probe = await browser.newPage();
  await probe.route("**/api/**", route => route.abort());
  await probe.goto(`${dev}/login`);
  const styleUrls = await probe.locator('link[rel="stylesheet"]').evaluateAll(links => links.map(l => l.href));
  const htmlClass = await probe.locator("html").getAttribute("class");
  let css = "";
  for (const url of styleUrls) css += await (await fetch(url)).text();
  assert.ok(css.length > 1000);
  await probe.close();
  server = createServer(async (request, response) => {
    if (request.url.startsWith("/_next/")) {
      const upstream = await fetch(`${dev}${request.url}`);
      response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") || "application/octet-stream" });
      response.end(Buffer.from(await upstream.arrayBuffer()));
    } else if (request.url === "/test.js") {
      response.writeHead(200, { "content-type": "text/javascript" }); response.end(compiled.outputFiles[0].text);
    } else {
      const he = request.url.includes("locale=he");
      response.writeHead(200, { "content-type": "text/html" });
      response.end(`<!doctype html><html lang="${he ? "he" : "en"}" dir="${he ? "rtl" : "ltr"}" class="${htmlClass}" data-theme="light"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script type="module" src="/test.js"></script></body></html>`);
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const locale of ["en", "he"]) for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    await page.route("**/*", route => route.request().url().startsWith(origin) ? route.continue() : route.abort());
    await page.addInitScript(() => {
      window.EventSource = class extends EventTarget {
        constructor() { super(); window.testSource = this; }
        close() {}
      };
    });
    await page.clock.install({ time: new Date("2026-10-16T09:12:00Z") });
    await page.goto(`${origin}/?locale=${locale}`);
    await expect(page.getByRole("heading", { name: "Product sync / Onboarding release" })).toBeVisible();
    await page.getByRole("tab").last().click();
    const panel = width > 1280 ? page.locator('aside[aria-label]') : page.getByRole("tabpanel");
    const figures = panel.locator("dd");
    await expect(figures.nth(1)).toHaveText("0");
    await expect(figures.first()).toContainText("12:0");
    const before = await figures.first().textContent();
    await page.clock.runFor(2200);
    assert.notEqual(await figures.first().textContent(), before, "clock advances before the first word");

    await page.evaluate(() => {
      window.testLive.segments = [
        { id:"a", start_ms:0, end_ms:10000, text:Array(20).fill("Ready?").join(" "), speaker:"Alice" },
        { id:"b", start_ms:10000, end_ms:40000, text:Array(60).fill("word").join(" "), speaker:"Bob" },
      ];
    });
    await page.clock.runFor(1600);
    await expect(figures.nth(1)).toHaveText("2");
    await expect(figures.nth(2)).toHaveText("1");
    await expect(figures.nth(3)).toContainText("0:30");
    const alice = panel.locator("li").filter({ hasText: "Alice" });
    await expect(alice).toContainText("25%");
    await expect(alice).toContainText("0:10");
    await expect(alice).toContainText("120");
    if (width > 1280) {
      assert.equal(await figures.first().textContent(), await page.getByRole("tabpanel").locator("dd").first().textContent(), "both views share one clock");
    }
    await page.screenshot({ path: `${output}/${locale}-${width}.png`, fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);

    await page.evaluate(() => window.testLive.segments.push({ id:"a2", start_ms:40000, end_ms:60000, text:Array(20).fill("Next?").join(" "), speaker:"Alice" }));
    await page.clock.runFor(1600);
    await expect(alice).toContainText("50%");
    await expect(alice).toContainText("80");
    await expect(figures.nth(2)).toHaveText("2");
    await page.evaluate(() => { window.testLive.segments[1].speaker = "Alice"; });
    await page.clock.runFor(1600);
    await expect(figures.nth(1)).toHaveText("1");
    await expect(alice).toContainText("100%");
    await expect(alice).toContainText("1:00");
    await expect(figures.nth(3)).toContainText("1:00");

    await page.evaluate(() => { window.testLive.fail = true; });
    await page.clock.runFor(1600);
    await expect(panel.getByRole("status")).not.toHaveText(locale === "en" ? "Live" : "\u05d7\u05d9");
    await expect(figures.nth(1)).toHaveText("1");
    await page.evaluate(() => { window.testLive.fail = false; });
    await page.clock.runFor(1600);
    await expect(panel.getByRole("status")).toHaveText(locale === "en" ? "Live" : "\u05d7\u05d9");

    await page.evaluate(() => {
      window.testLive.segments = Array.from({length:520}, (_,i) => ({
        id:String(i),start_ms:i*1000,end_ms:(i+1)*1000,text:i===0?"Ready?":"Yes.",speaker:i===0?"Alice":"Bob",
      }));
      sessionStorage.setItem("live-fixture", JSON.stringify(window.testLive));
    });
    await page.clock.runFor(1600);
    await expect(alice).toBeVisible();
    await expect(figures.nth(2)).toHaveText("1");
    await expect(figures.nth(3)).toHaveText("8:39");
    await page.reload();
    await page.getByRole("tab").last().click();
    await expect(figures.nth(1)).toHaveText("2");
    await expect(figures.nth(3)).toHaveText("8:39");

    // Incremental captions must preserve the provider's end time too.
    await page.evaluate(() => {
      sessionStorage.removeItem("live-fixture");
      window.testLive.metrics = false;
      window.testLive.replace = false;
      window.testLive.segments = [{id:"long",start_ms:0,end_ms:30000,text:"Short caption",speaker:"Alice"}];
      sessionStorage.setItem("live-fixture", JSON.stringify(window.testLive));
    });
    await page.reload();
    await page.getByRole("tab").last().click();
    await expect(alice).toContainText("0:30");
    await page.evaluate(() => { window.testLive.metrics = true; });
    await page.clock.runFor(1600);
    await page.evaluate(({marker, detailFirst}) => {
      // Reproduce the real lifecycle: still "capturing", no ended_at, but
      // the bot has stopped and its recording is waiting to be stored.
      window.testLive[marker] = new Date(Date.parse(window.testLive.started_at) + 800000).toISOString();
      if (detailFirst) {
        window.testLive.fail = true;
        window.testSource.dispatchEvent(new MessageEvent("status", { data: JSON.stringify({status:"capturing"}) }));
        window.testSource.dispatchEvent(new MessageEvent("status", { data: JSON.stringify({status:"capturing",saving_recording:true}) }));
      }
    }, {marker: locale === "en" ? "leave_requested_at" : "provider_completed_at", detailFirst: width < 1280});
    if (width < 1280) {
      await expect(panel.getByRole("status")).toHaveCount(0);
      const frozen = await figures.first().textContent();
      await page.clock.runFor(5000);
      await expect(figures.first()).toHaveText(frozen);
      await page.evaluate(() => { window.testLive.fail = false; });
    }
    await page.clock.runFor(1600);
    await expect(figures.first()).toHaveText("13:20");
    await expect(panel.getByRole("status")).toHaveCount(0);
    // The live feed may see the stop before the slower meeting detail stream.
    await page.getByRole("tab").first().click();
    await expect(page.locator('#live-notes-heading').locator('..').locator('..').getByRole('status')).toHaveText(
      locale === "en" ? "Draft saved" : "\u05d8\u05d9\u05d5\u05d8\u05d4 \u05e9\u05de\u05d5\u05e8\u05d4",
    );
    const noteRequests = await page.evaluate(() => window.noteRequests);
    await page.evaluate(() => {
      window.testSource.dispatchEvent(new MessageEvent("status", { data: JSON.stringify({status:"capturing"}) }));
      window.testSource.dispatchEvent(new MessageEvent("status", { data: JSON.stringify({status:"capturing",saving_recording:true}) }));
      sessionStorage.setItem("live-fixture", JSON.stringify(window.testLive));
    });
    if (locale === "en") await expect(page.getByText("Saving the recording", { exact: true })).toBeVisible();
    await page.getByRole("tab").last().click();
    await page.clock.runFor(35_000);
    assert.equal(await page.evaluate(() => window.noteRequests), noteRequests, "saving must not request new live notes");
    await expect(figures.first()).toHaveText("13:20");
    await expect(page.locator('#meeting-transcript h2')).not.toContainText(locale === "en" ? "Live" : "\u05d7\u05d9");
    await page.screenshot({ path: `${output}/${locale}-${width}-saving.png`, fullPage: true });
    await page.reload();
    await page.getByRole("tab").last().click();
    await expect(figures.first()).toHaveText("13:20");
    await expect(panel.getByRole("status")).toHaveCount(0);
    await page.clock.runFor(5000);
    await expect(figures.first()).toHaveText("13:20");

    await page.evaluate(() => {
      window.testLive.status = "captured";
      window.testLive.ended_at = new Date(Date.parse(window.testLive.started_at) + 900000).toISOString();
    });
    await page.clock.runFor(1600);
    await expect(figures.first()).toHaveText("13:20");

    await page.evaluate(() => {
      window.testLive.status = "ready";
      window.testSource.dispatchEvent(new MessageEvent("end"));
    });
    await expect(figures.nth(1)).toHaveText("4");
    await expect(figures.first()).toHaveText("0:30");
    assert.deepEqual(errors, []);
    console.log(`PASS ${locale} ${width}: live totals, corrections, saving freezes clock and notes, reload, final handoff`);
    await page.close();
  }
} finally {
  await browser.close();
  if (server) await new Promise(resolve => server.close(resolve));
}

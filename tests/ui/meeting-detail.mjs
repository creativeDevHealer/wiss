// Isolated browser verification: real page/components, fixture API, no production requests.
// Run with a local dev server: node tests/ui/meeting-detail.mjs
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";
import { createServer } from "node:http";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import ffmpeg from "ffmpeg-static";
import assert from "node:assert/strict";

const dev = process.env.UI_DEV_URL || "http://localhost:3000";
const output = ".data/meeting-detail-ui";
mkdirSync(output, { recursive: true });
const recording = `${output}/sample.mp4`;
if (!existsSync(recording)) execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-loop", "1", "-framerate", "10",
  "-i", "public/brand/wiss-meeting-cover-video.png", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000",
  "-t", "30", "-vf", "scale=960:540", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", recording], { windowsHide: true });

const compiled = await build({ entryPoints: ["tests/ui/meeting-detail-entry.tsx"], bundle: true, write: false, platform: "browser", format: "esm", jsx: "automatic",
  define: { "process.env.NODE_ENV": '"development"', "process.env": "{}" },
  plugins: [{ name: "isolated-meeting", setup(build) {
    // CSS modules: class names only (the page's stylesheet is the dev server's).
    build.onResolve({ filter: /\.module\.css$/ }, ({ path }) => ({ path, namespace: "css-module" }));
    build.onLoad({ filter: /.*/, namespace: "css-module" }, () => ({ loader: "js", contents: "export default new Proxy({}, { get: (_, key) => String(key) });" }));
    build.onResolve({ filter: /^next\/(link|navigation)$/ }, ({ path }) => ({ path, namespace: "mock" }));
    build.onResolve({ filter: /^@\/lib\/store$/ }, () => ({ path: "store", namespace: "mock" }));
    build.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ loader: "js", resolveDir: process.cwd(), contents:
      path === "next/link" ? "import React from 'react'; export default function Link({href,children,...props}) { return React.createElement('a',{href,...props},children) }" :
      path === "next/navigation" ? "export const useRouter=()=>({push:()=>{}}); export const usePathname=()=>'/meetings/meeting-ui-test';" : `
        import { meetingFixture, liveSegments } from './tests/ui/meeting-detail-fixture';
        const mode = new URLSearchParams(location.search).get('mode') || 'video';
        const fixture = meetingFixture(mode);
        window.testCalls = [];
        const store = { signedIn:true, user:{id: mode==='viewer'?'viewer-test':'owner-test', displayName: mode==='live'?'Adir Cohen':'Maya Cohen'}, theme:'light', refreshSessions:async()=>{}, set:()=>{} };
        export const useStore=()=>store;
        export const API='/api/v1';
        export class ApiError extends Error { constructor(code='',meta={}){ super(code); this.code=code; this.meta=meta; } };
        export async function api(path, options={}) {
          window.testCalls.push({path,...options});
          if(path.includes('?include=utterances')) return structuredClone(fixture);
          if(path==='/folders'||path==='/tags'||path.endsWith('/shares')) return {data:[]};
          if(path.endsWith('/share')) return {url:location.origin+'/s/test-share',mode:options.json.mode,expires_at:'2026-09-26T09:00:00Z',clip_status:null};
          if(path.endsWith('/sharing')) return {session:{id:'meeting-ui-test',title:'Product sync / Onboarding release',happened:'2026-09-20T09:00:00Z'},host:{user_id:'owner-test',name:'Adir Cohen',email:'adir@example.com'},workspace_name:'Wiss',can_edit:true,access:'link',view:'full',app_url:location.origin+'/meetings/meeting-ui-test',link_url:location.origin+'/s/test-share',embed_url:location.origin+'/embed/test-share',people:[],links:[],members:[]};
          if(path.endsWith('/silences')) return {status:'ready',silences:[]};
          if(path.startsWith('/utterances/')) return {text:options.json.text};
          if(path.includes('/live?after_ms=')) return {status:'capturing',replace:true,segments:liveSegments};
          if(path.endsWith('/assistant/events')) throw new ApiError('plan_required');
          if(path.startsWith('/chat?')) return {data:[]};
          throw new Error('Unexpected fixture API call: '+path);
        }
      ` }));
  } }],
});

const browser = await chromium.launch({ channel: "chrome", headless: true });
let server;
try {
  const probe = await browser.newPage();
  await probe.goto(`${dev}/login`);
  const styleUrls = await probe.locator('link[rel="stylesheet"]').evaluateAll(links => links.map(l => l.href));
  const htmlClass = await probe.locator("html").getAttribute("class");
  let css = "";
  for (const url of styleUrls) css += await (await fetch(url)).text();
  assert.ok(css.length > 1000);
  await probe.close();
  const videoBytes = readFileSync(recording);
  server = createServer(async (request, response) => {
    if (request.url.startsWith("/_next/")) {
      const upstream = await fetch(`${dev}${request.url}`);
      response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") || "application/octet-stream" });
      response.end(Buffer.from(await upstream.arrayBuffer()));
    } else if (request.url === "/sample.mp4") {
      const range = request.headers.range?.match(/bytes=(\d+)-(\d*)/);
      const start = range ? Number(range[1]) : 0;
      const end = range?.[2] ? Math.min(Number(range[2]), videoBytes.length - 1) : videoBytes.length - 1;
      response.writeHead(range ? 206 : 200, { "content-type": "video/mp4", "accept-ranges": "bytes", "content-length": end - start + 1,
        ...(range ? { "content-range": `bytes ${start}-${end}/${videoBytes.length}` } : {}) });
      response.end(videoBytes.subarray(start, end + 1));
    } else if (request.url === "/test.js") {
      response.writeHead(200, { "content-type": "text/javascript" }); response.end(compiled.outputFiles[0].text);
    } else {
      const he = request.url.includes("locale=he");
      const theme = request.url.includes("theme=dark") ? "dark" : "light";
      response.writeHead(200, { "content-type": "text/html" });
      response.end(`<!doctype html><html lang="${he ? "he" : "en"}" dir="${he ? "rtl" : "ltr"}" class="${htmlClass}" data-theme="${theme}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script type="module" src="/test.js"></script></body></html>`);
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const scenarios = [
    ["desktop-video", 1440, 960, "en", "video"], ["desktop-notes", 1440, 900, "en", "audio"],
    ["mobile-video", 390, 844, "en", "video"], ["mobile-he", 390, 844, "he", "video"],
    ["desktop-he", 1440, 900, "he", "video"], ["narrow", 320, 740, "en", "audio"],
    ["no-recording", 390, 844, "en", "none"], ["viewer", 1280, 900, "en", "viewer"],
    ["desktop-dark", 1440, 900, "en", "audio"], ["failed", 390, 844, "en", "failed"],
    ["live-he", 1440, 900, "he", "live"], ["live-mobile", 375, 812, "he", "live"], ["live-dark", 1440, 900, "en", "live"],
  ];
  for (const [name, width, height, locale, mode] of scenarios) {
    const page = await browser.newPage({ viewport: { width, height } });
    page.setDefaultTimeout(7000);
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    await page.route("**/*", route => route.request().url().startsWith(origin) ? route.continue() : route.abort());
    await page.goto(`${origin}/?locale=${locale}&mode=${mode}&theme=${name.includes("dark") ? "dark" : "light"}`);
    await expect(page.getByRole("heading", { name: "Product sync / Onboarding release" })).toBeVisible();
    const playable = mode !== "none" && mode !== "failed" && mode !== "live";
    // No recording, no player bar: nothing dead on screen.
    await expect(page.getByTestId("meeting-playback")).toBeVisible({ visible: playable });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${name}: horizontal overflow`);
    const media = page.locator("video,audio");
    if (mode === "live") {
      // The live preview reads like the record: one paragraph per turn, the
      // reader's own voice by name, talk time from the first line.
      await expect(page.locator('#meeting-transcript [data-utt="live-10"]')).toBeAttached();
      await page.getByRole("tab", { name: locale === "he" ? /תובנות/ : /Insights/ }).click();
      await expect(page.getByRole("tabpanel").getByText("Noa Peretz", { exact: true })).toBeVisible();
      await page.screenshot({ path: `${output}/${name}-insights.png`, fullPage: width < 768 });
      await page.getByRole("tab", { name: locale === "he" ? /שאל את/ : /Ask/ }).click();
      await page.screenshot({ path: `${output}/${name}-ask.png`, fullPage: width < 768 });
      await page.getByRole("tab", { name: locale === "he" ? /סיכום/ : /Summary/ }).first().click();
      // Live notes outside the plan: one quiet line, the questions so far still under it.
      await expect(page.getByRole("note").filter({ hasText: locale === "he" ? "סיכום חי אינו כלול" : "Live notes aren't included" })).toBeVisible({ timeout: 9000 });
      await expect(page.getByRole("tabpanel").getByText("Noa Peretz", { exact: true })).toBeVisible();
    } else if (playable) {
      await expect.poll(() => media.evaluate(el => el.readyState)).toBeGreaterThanOrEqual(2);
      await page.getByTestId("meeting-playback").getByRole("button", { name: locale === "he" ? "ניגון" : "Play", exact: true }).click();
      await expect.poll(() => media.evaluate(el => el.currentTime)).toBeGreaterThan(0.1);
      await page.getByTestId("meeting-playback").getByRole("button", { name: locale === "he" ? "השהיה" : "Pause", exact: true }).click();
      await expect.poll(() => media.evaluate(el => el.paused)).toBe(true);
      await expect(page.getByTestId("meeting-playback").getByRole("button", { name: locale === "he" ? "ניגון" : "Play", exact: true })).toBeVisible();
      if (mode === "video" || mode === "viewer") {
        const pixels = await media.evaluate(el => { const c=document.createElement('canvas'); c.width=32; c.height=18; const ctx=c.getContext('2d'); ctx.drawImage(el,0,0,32,18); return [...ctx.getImageData(0,0,32,18).data]; });
        assert.ok(new Set(pixels).size > 40, `${name}: video must have rendered pixels`);
        const before = await media.evaluate(el => el.currentTime);
        await page.getByRole("button", { name: locale === "he" ? "וידאו" : "Video", exact: true }).click();
        await expect(media).toBeHidden();
        await page.getByRole("button", { name: locale === "he" ? "וידאו" : "Video", exact: true }).click();
        await expect(media).toBeVisible();
        assert.equal(await media.evaluate(el => el.currentTime), before, "hiding video must retain playback position");
      }
    } else {
      await expect(page.getByText("No recording is available for this meeting", { exact: true })).toBeVisible();
    }
    if (name === "desktop-video") {
      await page.getByRole("button", { name: "Play from 0:07", exact: true }).click();
      await expect.poll(() => media.evaluate(el => el.currentTime)).toBeGreaterThanOrEqual(7);
      await page.getByTestId("meeting-playback").getByRole("button", { name: "Pause", exact: true }).click();
      await page.getByRole("combobox", { name: "Playback speed" }).selectOption("1.5");
      assert.equal(await media.evaluate(el => el.playbackRate), 1.5);
      await page.getByRole("button", { name: "Mute", exact: true }).click();
      assert.equal(await media.evaluate(el => el.muted), true);
      await page.getByRole("button", { name: "Unmute", exact: true }).click();
      await page.getByRole("button", { name: "Share", exact: true }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await expect(page.getByRole("dialog").getByText("Teammates with access")).toBeVisible();
      await expect(page.getByRole("dialog").getByRole("combobox", { name: "General access" })).toHaveValue("link");
      await page.keyboard.press("Escape");
      await page.getByRole("tab", { name: /Tasks/ }).click();
      await expect(page.getByText("Test Google and Microsoft calendar connections", { exact: true })).toBeVisible();
      await page.getByRole("tab", { name: "Summary", exact: true }).click();
    }
    // A reader opens Share too, to see who has access; the server decides that they cannot change it.
    if (mode === "viewer") assert.equal(await page.getByRole("button", { name: "Share", exact: true }).count(), 1);
    await page.screenshot({ path: `${output}/${name}.png`, fullPage: width < 768 });
    if (width < 768) {
      await page.getByRole("button", { name: locale === "he" ? "תמלול" : "Transcript", exact: true }).click();
      await expect(page.locator(`#meeting-transcript [data-utt="${mode === "live" ? "live-0" : "u0"}"]`)).toBeVisible();
      await page.locator('#meeting-transcript input[type="text"], #meeting-transcript input:not([type])').fill("Google");
      await expect(page.locator('#meeting-transcript mark').first()).toBeVisible();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      await page.screenshot({ path: `${output}/${name}-transcript.png`, fullPage: true });
    }
    assert.deepEqual(errors, [], `${name}: browser errors`);
    console.log(`PASS ${name}: layout, playback, permissions and media checks`);
    await page.close();
  }
} finally {
  await browser.close();
  if (server) await new Promise(resolve => server.close(resolve));
}

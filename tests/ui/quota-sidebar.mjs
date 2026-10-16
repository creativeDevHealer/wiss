// Real sidebar, quota hook and plan dialog with isolated API fixtures.
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";
import { createServer } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import assert from "node:assert/strict";

const output = ".data/quota-sidebar-ui";
mkdirSync(output, { recursive: true });
const css = (await postcss([tailwind()]).process(readFileSync("src/app/globals.css", "utf8"), { from: "src/app/globals.css" })).css;
const compiled = await build({
  entryPoints: ["tests/ui/quota-sidebar-entry.tsx"], bundle: true, write: false, platform: "browser", format: "esm", jsx: "automatic",
  define: { "process.env.NODE_ENV": '"development"', "process.env": "{}" },
  plugins: [{ name: "quota-fixture", setup(b) {
    b.onResolve({ filter: /^next\/(link|navigation|image)$/ }, ({ path }) => ({ path, namespace: "mock" }));
    b.onResolve({ filter: /^@\/lib\/store$/ }, () => ({ path: "store", namespace: "mock" }));
    b.onResolve({ filter: /^@\/components\/team\/WorkspaceSwitcher$/ }, () => ({ path: "workspace", namespace: "mock" }));
    b.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ loader: "js", resolveDir: process.cwd(), contents:
      path === "next/link" ? "import React from 'react'; export default function Link({href,children,...p}){return React.createElement('a',{href,...p},children)}" :
      path === "next/image" ? "import React from 'react'; export default function Image({src,alt,width,height,className,style}){return React.createElement('img',{src:typeof src==='string'?src:src.src,alt,width,height,className,style})}" :
      path === "next/navigation" ? "export const useRouter=()=>({push:()=>{}}); export const usePathname=()=>'/dashboard';" :
      path === "workspace" ? "export const WorkspaceSwitcher=()=>null;" : `
        const trial=new URLSearchParams(location.search).get('trial')==='1';
        const plan={code:trial?'trial':'business',display_name:trial?'Trial':'Business',sort_order:1,quota_seconds:144000,features:{},max_session_seconds:10800};
        const store={user:{id:'test-owner',displayName:'Alex',plan:plan.code},theme:'light',hydrated:true,ready:true,set:()=>{},signOut:async()=>{}};
        export const useStore=()=>store;
        export const API='/api/v1';
        export class ApiError extends Error {}
        window.quota={period:'2026-10',entitled_seconds:144000,consumed_seconds:5400,held_seconds:0,remaining_seconds:138600,
          topup_seconds:0,plan_code:plan.code,max_session_seconds:10800,warning:'none',resets_at:'2026-11-01T00:00:00Z',auto_recharge_enabled:false,
          meetings:trial?{used:2,limit:5,remaining:3,warning:'none'}:null};
        export async function api(path){
          if(path==='/plans')return {data:[plan]};
          if(path==='/billing/quota')return {...window.quota};
          throw new Error('Unexpected request: '+path);
        }
      ` }));
  } }],
});
const server = createServer((req, res) => {
  if (req.url === "/test.js") { res.writeHead(200, { "content-type": "text/javascript" }); res.end(compiled.outputFiles[0].text); return; }
  if (req.url.startsWith("/brand/")) {
    const name = req.url.split("?")[0];
    if (!/^\/brand\/[a-zA-Z0-9._-]+$/.test(name)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": name.endsWith(".svg") ? "image/svg+xml" : "image/png" });
    res.end(readFileSync("public" + name)); return;
  }
  const he = req.url.includes("locale=he");
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<!doctype html><html lang="${he ? "he" : "en"}" dir="${he ? "rtl" : "ltr"}" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script type="module" src="/test.js"></script></body></html>`);
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ channel: "chromium", headless: true });
try {
  for (const locale of ["en", "he"]) for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    await page.route("**/*", r => r.request().url().startsWith(origin) ? r.continue() : r.abort());
    await page.goto(`${origin}/?locale=${locale}`);
    const bar = page.locator("aside").getByRole("progressbar");
    const pod = bar.locator("..");
    await expect(bar).toHaveAttribute("aria-valuenow", "90");
    await expect(bar).toHaveAttribute("aria-valuemax", "2400");
    await expect(pod).toContainText("90 / 2,400");
    await expect(pod).toContainText("2,310");
    if (locale === "en") {
      await expect(bar).toHaveAttribute("aria-valuetext", "90 of 2,400 transcription minutes used");
      await expect(pod).toContainText("transcription minutes");
    }
    assert.equal(await bar.locator("div").evaluate(el => el.style.width), "3.75%");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    assert.equal(await pod.evaluate(el => el.scrollWidth > el.clientWidth), false);
    await expect.poll(() => page.locator("img").evaluateAll(imgs => imgs.every(i => i.complete && i.naturalWidth > 0))).toBe(true);
    await pod.screenshot({ path: `${output}/${locale}-${width}.png`, animations: "disabled" });

    // The details dialog still describes the billed hours, including its ARIA units.
    await pod.getByRole("button").first().click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "1.5");
    await expect(dialog.getByRole("progressbar")).toHaveAttribute("aria-valuemax", "40");
    if (locale === "en") await expect(dialog.getByRole("progressbar")).toHaveAttribute("aria-label", "Monthly transcription hours");
    await page.keyboard.press("Escape");

    await page.evaluate(() => { window.quota.consumed_seconds = 30; window.quota.remaining_seconds = 143970; window.dispatchEvent(new Event("focus")); });
    await expect(bar).toHaveAttribute("aria-valuenow", "0.5");
    await expect(pod).toContainText("0.5 / 2,400");
    await expect(pod).toContainText("2,399.5");
    await page.evaluate(() => { window.quota.consumed_seconds = 144000; window.quota.remaining_seconds = 0; window.quota.warning = "exhausted"; window.dispatchEvent(new Event("focus")); });
    await expect(bar).toHaveAttribute("aria-valuenow", "2400");
    if (locale === "en") await expect(pod).toContainText("Minutes used up");

    await page.goto(`${origin}/?locale=${locale}&trial=1`);
    await expect(bar).toHaveAttribute("aria-valuenow", "2");
    await expect(bar).toHaveAttribute("aria-valuemax", "5");
    await expect(pod).toContainText("2 / 5");
    assert.deepEqual(errors, []);
    console.log(`PASS ${locale} ${width}: minutes, remaining, accessibility, sub-minute usage, exhaustion, trial and details`);
    await page.close();
  }
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }

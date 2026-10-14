// Isolated browser verification of meeting sharing (FR-MTG-005): the share
// dialog, the public view at the summary level, and the invitation email.
// Real components, a mocked API, no server and no database — the stylesheet is
// compiled here from src/app/globals.css.
//
//   node tests/ui/share-dialog.mjs        screenshots in .data/share-dialog-ui/
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";

const output = ".data/share-dialog-ui";
mkdirSync(output, { recursive: true });

const css = (await postcss([tailwind()]).process(readFileSync("src/app/globals.css", "utf8"), { from: "src/app/globals.css" })).css;

const compiled = await build({
  entryPoints: ["tests/ui/share-dialog-entry.tsx"], bundle: true, write: false, platform: "browser", format: "esm", jsx: "automatic",
  define: { "process.env.NODE_ENV": '"development"', "process.env": "{}" },
  plugins: [{ name: "isolated-share", setup(b) {
    b.onResolve({ filter: /\.module\.css$/ }, ({ path }) => ({ path, namespace: "css-module" }));
    b.onLoad({ filter: /.*/, namespace: "css-module" }, () => ({ loader: "js", contents: "export default new Proxy({}, { get: (_, key) => String(key) });" }));
    b.onResolve({ filter: /^next\/(link|navigation|image)$/ }, ({ path }) => ({ path, namespace: "mock" }));
    b.onResolve({ filter: /^@\/lib\/store$/ }, () => ({ path: "store", namespace: "mock" }));
    b.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ loader: "js", resolveDir: process.cwd(), contents:
      path === "next/link" ? "import React from 'react'; export default function Link({href,children,...p}){return React.createElement('a',{href,...p},children)}" :
      path === "next/image" ? "import React from 'react'; export default function Image({src,alt,width,height,className,style}){return React.createElement('img',{src:typeof src==='string'?src:src?.src,alt,width,height,className,style})}" :
      path === "next/navigation" ? "export const useRouter=()=>({push:()=>{}}); export const usePathname=()=>'/';" : `
      export const useStore=()=>({ signedIn:true, user:{ id:'owner' }, theme:'light', set:()=>{} });
      export const API='/api/v1';
      export class ApiError extends Error { constructor(status, code, detail, meta={}) { super(detail); this.status=status; this.code=code; this.meta=meta; } }
      const params = new URLSearchParams(location.search);
      const scene = params.get('scene') || 'share';
      const access = params.get('access') || (scene === 'embed-on' ? 'link' : 'restricted');
      const base = {
        session: { id: '01M4X1D5RZDAYEF6FCGC30ZP03', title: 'Q4 pricing review', happened: '2026-10-12T09:00:00Z' },
        host: { user_id: 'owner', name: 'Adir Cohen', email: 'adir@dply.co' },
        workspace_name: 'Dply',
        can_edit: scene !== 'readonly',
        access, view: params.get('view') || 'transcript',
        app_url: 'https://app.wiss.co.il/meetings/01M4X1D5RZDAYEF6FCGC30ZP03',
        link_url: access === 'link' ? 'https://app.wiss.co.il/s/3f9c2a…' : null,
        embed_url: access === 'link' ? 'https://app.wiss.co.il/embed/3f9c2a7d41e0b8' : null,
        people: [
          { share_id: 's1', user_id: 'u1', email: 'noa@dply.co', name: 'Noa Peretz', teammate: true, pending: false },
          { share_id: 's2', user_id: 'u2', email: 'gabriel@dply.co', name: 'Gabriel Levi', teammate: false, pending: false },
          { share_id: 's3', user_id: null, email: 'dana@client.example', name: null, teammate: false, pending: true },
        ],
        links: scene === 'readonly' ? [] : [{ share_id: 'l1', title: 'Pricing objection', expires_at: '2026-10-19T09:00:00Z', range_start_ms: 61000, range_end_ms: 95000, clip_status: 'ready' }],
        members: [
          { user_id: 'u1', name: 'Noa Peretz', email: 'noa@dply.co' },
          { user_id: 'u4', name: 'Alon Aboksis', email: 'alon@dply.co' },
          { user_id: 'u5', name: 'Alona Shapiro', email: 'alona@dply.co' },
        ],
      };
      let state = structuredClone(base);
      window.calls = [];
      window.failNext = false;
      export async function api(path, options = {}) {
        window.calls.push({ path, method: options.method || 'GET', json: options.json });
        await new Promise(r => setTimeout(r, 30));
        if (window.failNext) { window.failNext = false; throw new ApiError(500, 'internal_error', 'boom'); }
        if (path.endsWith('/sharing') && options.method === 'PUT') {
          state = { ...state, ...options.json };
          state.link_url = state.access === 'link' ? 'https://app.wiss.co.il/s/3f9c2a…' : null;
          state.embed_url = state.access === 'link' ? 'https://app.wiss.co.il/embed/3f9c2a7d41e0b8' : null;
          return structuredClone(state);
        }
        if (path.endsWith('/sharing')) return structuredClone(state);
        if (path.endsWith('/share')) {
          for (const email of options.json.emails) {
            const m = state.members.find(x => x.email === email);
            state.people.push({ share_id: 'n' + state.people.length, user_id: m ? m.user_id : null, email, name: m ? m.name : null, teammate: !!m, pending: !m });
          }
          return { mode: 'person', added: [], notified: true };
        }
        if (path.startsWith('/shares/')) { state.people = state.people.filter(p => '/shares/' + p.share_id !== path); return { ok: true }; }
        if (path.startsWith('/public/shares/')) return {
          title: 'Q4 pricing review', session_title: 'Q4 pricing review', started_at: '2026-10-12T09:00:00Z', language: 'en',
          expires_at: null, view: 'summary', range: null, clip_status: null, media_url: null, media_kind: 'audio',
          summary: { overview: 'The team agreed to hold list prices for Q4 and to offer a 10% annual-plan discount to the three largest accounts.',
            key_points: [{ text: 'List prices stay unchanged through December.' }, { text: 'Annual plans get a 10% discount for top accounts.' }],
            decisions: [{ text: 'Ship the new pricing page on 1 November.' }], open_questions: [{ text: 'Do we grandfather existing monthly customers?' }],
            sections: null, template: 'general' },
          actions: [{ text: 'Send the revised deck to the three accounts', owner: 'Noa Peretz', due_date: '2026-10-20', status: 'open' },
            { text: 'Update the pricing page copy', owner: 'Alon Aboksis', due_date: null, status: 'done' }],
          utterances: [], participants: [],
        };
        throw new Error('Unexpected fixture API call: ' + path);
      }` }));
  } }],
});

// The invitation email, rendered by the real template (through tsx: it is server code).
const emailHtml = execFileSync(process.execPath, ["--import", "tsx", "--import", "./tests/setup/server-only.mjs", "-e", `
  const { renderShareInvite } = await import("./src/lib/server/workers/shareInvite.ts");
  const he = renderShareInvite({ locale: "he", sharer: "אדיר כהן", title: "סקירת תמחור רבעון 4", view: "transcript", url: "https://app.wiss.co.il/register?next=%2Fmeetings%2F01M4X1D5RZDAYEF6FCGC30ZP03", hasAccount: false });
  const en = renderShareInvite({ locale: "en", sharer: "Adir Cohen", title: "Q4 pricing review", view: "summary", url: "https://app.wiss.co.il/meetings/01M4X1D5RZDAYEF6FCGC30ZP03", hasAccount: true, settingsUrl: "https://app.wiss.co.il/settings?tab=notifications" });
  process.stdout.write(JSON.stringify({ he: he.html, en: en.html }));
`], { encoding: "utf8", env: { ...process.env, APP_URL: "https://app.wiss.co.il", AUTH_SECRET: "harness" } });
const emails = JSON.parse(emailHtml);
writeFileSync(`${output}/invite-he.html`, emails.he);
writeFileSync(`${output}/invite-en.html`, emails.en);

const server = createServer((request, response) => {
  if (request.url === "/test.js") {
    response.writeHead(200, { "content-type": "text/javascript" });
    response.end(compiled.outputFiles[0].text);
  } else if (request.url.startsWith("/email/")) {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(request.url.includes("he") ? emails.he : emails.en);
  } else {
    const he = request.url.includes("locale=he");
    const dark = request.url.includes("theme=dark");
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html><html lang="${he ? "he" : "en"}" dir="${he ? "rtl" : "ltr"}" data-theme="${dark ? "dark" : "light"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script type="module" src="/test.js"></script></body></html>`);
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ channel: "chrome", headless: true });

async function page(query, viewport = { width: 1280, height: 1000 }) {
  const p = await browser.newPage({ viewport });
  p.setDefaultTimeout(7000);
  const errors = [];
  p.on("pageerror", (err) => errors.push(err.message));
  await p.route("**/*", (route) => (route.request().url().startsWith(origin) ? route.continue() : route.abort()));
  await p.goto(`${origin}/?${query}`);
  return { p, errors };
}
const shot = async (p, name, full = false) => {
  await p.waitForTimeout(150);
  await p.screenshot({ path: `${output}/${name}.png`, fullPage: full });
};

try {
  // Share tab, restricted, with people — then each general-access option.
  {
    const { p, errors } = await page("scene=share&locale=en");
    const dialog = p.getByRole("dialog");
    await expect(dialog.getByText("Teammates with access")).toBeVisible();
    await expect(dialog.getByText("Host", { exact: true })).toBeVisible();
    await expect(dialog.getByText("Others with access")).toBeVisible();
    await expect(dialog.getByText("Invited · no account yet")).toBeVisible();
    await shot(p, "share-restricted-en");

    // Autocomplete: a teammate by name, then an outsider by address.
    const box = dialog.getByRole("combobox", { name: "People to share with" });
    await box.fill("alo");
    await expect(dialog.getByRole("listbox").getByRole("option")).toHaveCount(2);
    await shot(p, "share-autocomplete-en");
    await box.press("Enter");
    await box.fill("gabi@partner.example");
    await box.press("Enter");
    await expect(dialog.getByRole("button", { name: "Remove gabi@partner.example" })).toBeVisible();
    await dialog.getByRole("button", { name: "Share", exact: true }).click();
    // Shown at once, before the server answers; then confirmed.
    await expect(dialog.getByText("Alon Aboksis")).toBeVisible();
    await expect(dialog.getByRole("status")).toContainText("Shared");
    await expect(dialog.getByText("gabi@partner.example").first()).toBeVisible();
    const post = await p.evaluate(() => window.calls.find((c) => c.method === "POST"));
    assert.deepEqual(post.json, { mode: "person", emails: ["alon@dply.co", "gabi@partner.example"] });

    // Remove, optimistic; a failed remove rolls back.
    await p.evaluate(() => { window.failNext = true; });
    await dialog.getByRole("button", { name: "Remove access for Noa Peretz" }).click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    await expect(dialog.getByText("Noa Peretz")).toBeVisible();
    await dialog.getByRole("button", { name: "Remove access for Noa Peretz" }).click();
    await expect(dialog.getByRole("button", { name: "Remove access for Noa Peretz" })).toHaveCount(0);

    for (const access of ["workspace", "link"]) {
      await dialog.getByRole("combobox", { name: "General access" }).selectOption(access);
      await expect(dialog.getByRole("combobox", { name: "General access" })).toHaveValue(access);
      await shot(p, `share-${access}-en`);
    }
    // The view level, each choice.
    for (const view of ["Summary", "Everything"]) {
      await dialog.getByRole("radio", { name: new RegExp(`^${view === "Summary" ? "Summary" : "Everything"}`) }).click();
      await expect(dialog.getByRole("radio", { name: new RegExp(`^${view}`) })).toHaveAttribute("aria-checked", "true");
    }
    await shot(p, "share-view-picker-en", true);
    const puts = await p.evaluate(() => window.calls.filter((c) => c.method === "PUT").map((c) => c.json));
    assert.deepEqual(puts, [{ access: "workspace" }, { access: "link" }, { view: "summary" }, { view: "full" }]);

    // Copy link with link access copies the public link.
    await p.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await dialog.getByRole("button", { name: "Copy link" }).click();
    assert.equal(await p.evaluate(() => navigator.clipboard.readText()), "https://app.wiss.co.il/s/3f9c2a…");

    // Embed tab with link access.
    await dialog.getByRole("tab", { name: "Embed" }).click();
    await expect(dialog.getByRole("textbox")).toHaveValue(/<iframe src="https:\/\/app\.wiss\.co\.il\/embed\//);
    await dialog.getByRole("radio", { name: /Fixed/ }).click();
    await expect(dialog.getByRole("textbox")).toHaveValue(/width="640" height="480"/);
    await shot(p, "embed-on-en");
    assert.deepEqual(errors, []);
    await p.close();
  }

  // Embed tab without link access: explained, one click to switch.
  {
    const { p, errors } = await page("scene=embed-off&locale=en");
    const dialog = p.getByRole("dialog");
    await dialog.getByRole("tab", { name: "Embed" }).click();
    await expect(dialog.getByText(/needs link access/)).toBeVisible();
    await shot(p, "embed-off-en");
    await dialog.getByRole("button", { name: "Turn on link access" }).click();
    await expect(dialog.getByRole("textbox")).toHaveValue(/embed/);
    assert.deepEqual(errors, []);
    await p.close();
  }

  // "Share with the team" from the meetings list, Hebrew RTL, and on a phone.
  for (const [name, viewport] of [["team-he", { width: 1280, height: 1000 }], ["team-he-mobile", { width: 390, height: 844 }]]) {
    const { p, errors } = await page("scene=team&locale=he", viewport);
    const dialog = p.getByRole("dialog");
    await expect(dialog.getByText("לתת לכל מי שב־Dply גישה לפגישה?")).toBeVisible();
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${name}: horizontal overflow`);
    await shot(p, name, viewport.width < 768);
    await dialog.getByRole("button", { name: "שתף עם הצוות" }).click();
    await expect(dialog.getByRole("combobox", { name: "גישה כללית" })).toHaveValue("workspace");
    assert.deepEqual(errors, []);
    await p.close();
  }

  // A reader who cannot change anything.
  {
    const { p, errors } = await page("scene=readonly&locale=en&access=workspace");
    const dialog = p.getByRole("dialog");
    await expect(dialog.getByText(/Only the meeting's owner/)).toBeVisible();
    assert.equal(await dialog.getByRole("button", { name: /Remove access/ }).count(), 0);
    assert.equal(await dialog.getByRole("combobox").count(), 0, "no field and no access picker");
    await shot(p, "share-readonly-en");
    assert.deepEqual(errors, []);
    await p.close();
  }

  // The public view at the summary level, and the embed.
  for (const [scene, name, viewport] of [["public", "public-summary-en", { width: 1280, height: 900 }], ["public", "public-summary-he-mobile", { width: 390, height: 844 }], ["embed-page", "embed-page-en", { width: 640, height: 480 }]]) {
    const he = name.includes("-he");
    const { p, errors } = await page(`scene=${scene}&locale=${he ? "he" : "en"}`, viewport);
    await expect(p.getByRole("heading", { name: "Q4 pricing review" })).toBeVisible();
    await expect(p.getByText(he ? /סיכום ומשימות בלבד/ : /Summary and action items only/)).toBeVisible();
    assert.equal(await p.getByRole("heading", { name: he ? "תמלול" : "Transcript" }).count(), 0, "no transcript section");
    assert.equal(await p.locator("audio,video").count(), 0, "no player");
    await shot(p, name, true);
    assert.deepEqual(errors, []);
    await p.close();
  }

  // The invitation email.
  for (const lang of ["he", "en"]) {
    const p = await browser.newPage({ viewport: { width: 720, height: 900 } });
    await p.goto(`${origin}/email/${lang}`);
    await p.screenshot({ path: `${output}/invite-email-${lang}.png`, fullPage: true });
    await p.close();
  }
  console.log(`PASS share dialog, public view and invitation — screenshots in ${output}`);
} finally {
  await browser.close();
  server.close();
}

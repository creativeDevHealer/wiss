// Real workspace and hooks, isolated fixtures. No database or external AI calls.
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";
import { createServer } from "node:http";
import { readFileSync, mkdirSync } from "node:fs";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import assert from "node:assert/strict";

const output = ".data/live-tasks-chat-ui";
mkdirSync(output, { recursive: true });
const css = (await postcss([tailwind()]).process(readFileSync("src/app/globals.css", "utf8"), { from: "src/app/globals.css" })).css
  + readFileSync("src/components/meetings/LiveMeetingNotes.module.css", "utf8");
const compiled = await build({
  entryPoints: ["tests/ui/meeting-detail-entry.tsx"], bundle: true, write: false, platform: "browser", format: "esm", jsx: "automatic",
  define: { "process.env.NODE_ENV": '"development"', "process.env": "{}" },
  plugins: [{ name: "live-workspace", setup(b) {
    b.onResolve({ filter: /\.module\.css$/ }, ({ path }) => ({ path, namespace: "css-module" }));
    b.onLoad({ filter: /.*/, namespace: "css-module" }, () => ({ loader: "js", contents: "export default new Proxy({}, {get:(_,k)=>String(k)});" }));
    b.onResolve({ filter: /^next\/(link|navigation|image)$/ }, ({ path }) => ({ path, namespace: "mock" }));
    b.onResolve({ filter: /^@\/lib\/store$/ }, () => ({ path: "store", namespace: "mock" }));
    b.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ loader: "js", resolveDir: process.cwd(), contents:
      path === "next/link" ? "import React from 'react'; export default function Link({href,children,...p}){return React.createElement('a',{href,...p},children)}" :
      path === "next/image" ? "import React from 'react'; export default function Image({src,alt,width,height,className,style}){return React.createElement('img',{src:typeof src==='string'?src:src.src,alt,width,height,className,style})}" :
      path === "next/navigation" ? "export const useRouter=()=>({push:()=>{}}); export const usePathname=()=>'/meetings/meeting-ui-test';" : `
        import {meetingFixture} from './tests/ui/meeting-detail-fixture';
        import {liveInsights} from './src/lib/live-insights';
        const shared=new URLSearchParams(location.search).get('shared')==='1';
        const store={signedIn:true,user:{id:shared?'reader-test':'owner-test',displayName:'Dana'},theme:'light',refreshSessions:async()=>{},set:()=>{}};
        export const useStore=()=>store;export const API='/api/v1';
        export class ApiError extends Error {constructor(status){super('fixture error');this.status=status;}}
        window.calls=[];
        window.flow={status:'capturing',view:'full',offline:false,segments:[],notes:null,history:[],manual:[],stopped:false};
        const preview=()=>({status:window.flow.status,view:window.flow.view,active:!window.flow.stopped,notes:window.flow.notes,
          replace:true,segments:window.flow.view==='summary'?[]:window.flow.segments,insights:null,live_available:true});
        export async function api(path,options={}) {
          const f=window.flow;window.calls.push({path,method:options.method||'GET'});
          if(path==='/folders'||path==='/tags'||path.endsWith('/shares'))return {data:[]};
          if(path.startsWith('/chat?'))return {data:structuredClone(f.history).reverse()};
          if(path.includes('?include=utterances')) {
            const d=meetingFixture(f.status==='ready'?'audio':'live');d.session.status=f.status;d.session.saving_recording=f.stopped&&f.status==='capturing';
            d.session.can_write=!shared;d.view_level=f.view;d.media_url=null;
            d.actions=[...(f.status==='ready'?[{id:'final-task',text:'Final: send the approved proposal',owner_participant_id:null,due_date:null,status:'open',source_utterance_id:'u0',created_by:null}]:[]),...f.manual];
            return d;
          }
          if(path.endsWith('/action-items')&&options.method==='POST') {
            const row={id:'manual-task',text:options.json.text,owner_participant_id:null,due_date:null,status:'open',source_utterance_id:null,created_by:'owner-test'};
            f.manual.push(row);return row;
          }
          if(f.offline)throw new ApiError(503);
          if(path.endsWith('/preview'))return structuredClone(preview());
          if(path.includes('/live?'))return {status:f.status,replace:true,segments:structuredClone(f.segments),insights:liveInsights(f.segments,{status:f.status,started_at:'2026-10-17T09:00:00Z',ended_at:f.stopped?'2026-10-17T09:02:00Z':null})};
          if(path.includes('/assistant/')) {
            if(shared)throw new Error('Shared reader accessed the private assistant');
            return {notes:structuredClone(f.notes),updating:false};
          }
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
    res.writeHead(200, { "content-type": name.endsWith(".svg") ? "image/svg+xml" : "image/png" }); res.end(readFileSync("public" + name)); return;
  }
  const he = req.url.includes("locale=he");
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<!doctype html><html lang="${he ? "he" : "en"}" dir="${he ? "rtl" : "ltr"}" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script type="module" src="/test.js"></script></body></html>`);
});
await new Promise(r => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ channel: "chromium", headless: true });
try {
  for (const shared of [false, true]) for (const [locale, width] of [["en", 1440], ["en", 390], ["he", 1440], ["he", 390]]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.route("**/*", r => r.request().url().startsWith(origin) ? r.continue() : r.abort());
    await page.route("**/api/v1/sessions/*/chat", async route => {
      const body = route.request().postDataJSON();
      assert.deepEqual(Object.keys(body).sort(), ["intent", "message"]);
      const result = await page.evaluate(body => {
        const final = window.flow.status === "ready";
        const answer = final ? "Final answer from the full transcript." : "Live answer about the proposal.";
        const citations = [{utterance_id:final?'u0':'phrase-one',start_ms:0,quote:answer,...(!final?{source:'live'}:{})}];
        const result = {found:true,answer,citations,sources:[],searched:{sessions:1,from:null,to:null},provisional:!final};
        window.flow.history.push({question:body.message,...result});
        return result;
      }, body);
      await route.fulfill({ status: 200, contentType: "text/event-stream", body: `event: delta\ndata: ${JSON.stringify({text:result.answer})}\n\nevent: done\ndata: ${JSON.stringify(result)}\n\n` });
    });
    await page.addInitScript(() => {
      window.EventSource = class extends EventTarget { constructor(){super();window.source=this;} close(){} };
    });
    await page.clock.install({ time: new Date("2026-10-17T09:01:00Z") });
    await page.goto(`${origin}/?locale=${locale}&shared=${shared ? 1 : 0}`);
    await page.locator("#tab-ask").click();
    const panel = page.getByRole("tabpanel");
    await expect(panel.locator('button[type="submit"]:visible')).toBeDisabled();
    await page.evaluate(() => {
      window.flow.segments=[{id:'phrase-one',start_ms:0,end_ms:10000,text:'Dana will send the proposal on Monday.',speaker:'Dana'}];
      window.flow.notes={summary:'The proposal was discussed.',key_points:[
        'Audio connectivity was checked; greetings and brief acknowledgments were exchanged.',
        '\u05d4\u05e6\u05e2\u05ea \u05d4\u05de\u05d7\u05d9\u05e8 \u05e0\u05e9\u05dc\u05d7\u05d4 \u05dc\u05d3\u05e0\u05d4.',
        'Budget: $1,250 (\u05d3\u05e0\u05d4), due Monday.'
      ],decisions:['Keep the pilot on schedule.'],open_questions:['Who will validate the proposal?'],action_items:[{text:'Draft: send proposal Monday',owner:'Dana',due:'Monday'}],as_of_ms:10000,updated_at:new Date().toISOString(),revision:1};
    });
    await page.clock.runFor(12500);
    await panel.getByRole("textbox").fill("What is the next step?");
    await panel.locator('button[type="submit"]:visible').click();
    await expect(panel.getByText("Live answer about the proposal.", {exact:true})).toBeVisible();
    await panel.getByRole("textbox").fill("Unsent follow-up");

    await page.locator("#tab-tasks").click();
    await expect(panel.getByText("Draft: send proposal Monday", {exact:true})).toBeVisible();
    assert.equal(await panel.locator("#live-tasks-title").count(), 1);
    if (!shared) {
      await panel.getByRole('button').last().click();
      await panel.locator('input[maxlength="1000"]').fill("Manual: arrange a follow-up");
      await panel.locator('button[type="submit"]:visible').click();
      await expect(panel.getByText("Manual: arrange a follow-up", {exact:true})).toBeVisible();
    }
    await page.evaluate(() => {
      window.flow.notes={...window.flow.notes,revision:2,action_items:[{text:'Corrected: send proposal Tuesday',owner:'Dana',due:'Tuesday'}]};
      window.flow.segments[0].text='Dana will send the proposal on Tuesday.';
    });
    await page.clock.runFor(33000);
    await expect(panel.getByText("Corrected: send proposal Tuesday", {exact:true})).toBeVisible();
    await expect(panel.getByText("Draft: send proposal Monday", {exact:true})).toHaveCount(0);
    if (!shared) {
      await page.evaluate(() => { window.flow.offline = true; });
      await page.clock.runFor(12500);
      await expect(panel.getByRole("alert")).toBeVisible();
      await expect(panel.getByText("Corrected: send proposal Tuesday", {exact:true})).toBeVisible();
      await page.evaluate(() => {
        window.flow.offline = false;
        window.flow.notes = {...window.flow.notes, revision:3, action_items:[...window.flow.notes.action_items,{text:'New: confirm the budget',owner:null,due:null}]};
        window.flow.segments.push({id:'phrase-two',start_ms:10000,end_ms:12000,text:'We will confirm the budget.',speaker:'Dana'});
      });
      await page.clock.runFor(33000);
      await expect(panel.getByRole("alert")).toHaveCount(0);
      await expect(panel.getByText("New: confirm the budget", {exact:true})).toBeVisible();
    }
    const calls = await page.evaluate(() => window.calls);
    if (shared) assert.equal(calls.some(c=>c.path.includes('/assistant/')),false);
    else assert.ok(calls.filter(c=>c.path.endsWith('/assistant/events')).length>=2,"generation continues outside Summary");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.screenshot({path:`${output}/${shared?'reader':'owner'}-${locale}-${width}-tasks.png`,fullPage:true,animations:'disabled'});

    await page.locator("#tab-summary").click();
    const noteItems = panel.locator('.notes .list li');
    await expect(noteItems).toHaveCount(5);
    // Text direction must not flip the list marker or its alignment in the UI.
    const alignment = await noteItems.evaluateAll(items => items.map(item => {
      const text = item.querySelector('bdi');
      const range = document.createRange(); range.selectNodeContents(text ?? item);
      const rect = item.getBoundingClientRect();
      const textRect = range.getBoundingClientRect();
      const style = getComputedStyle(item), marker = getComputedStyle(item, '::before');
      const rtl = document.documentElement.dir === 'rtl';
      return {direction:style.direction,textDirection:text ? getComputedStyle(text).direction : null,
        markerInset:rtl ? marker.right : marker.left,
        textEdgeGap:rtl ? rect.right - parseFloat(style.paddingRight) - textRect.right : textRect.left - rect.left - parseFloat(style.paddingLeft)};
    }));
    for (const item of alignment) {
      assert.equal(item.direction, locale === 'he' ? 'rtl' : 'ltr');
      assert.equal(item.markerInset, '2px');
      assert.ok(Math.abs(item.textEdgeGap) < 1, JSON.stringify(item));
    }
    assert.deepEqual(alignment.map(item => item.textDirection), ['ltr','rtl','ltr','ltr','ltr']);
    const proseAlignment = await panel.locator('.notes .overview p, .notes .actions p, .notes .actions .meta').evaluateAll(items => items.map(item => {
      const range = document.createRange(); range.selectNodeContents(item.querySelector('bdi') ?? item);
      const rect = item.getBoundingClientRect(), textRect = range.getBoundingClientRect();
      return {direction:getComputedStyle(item).direction,
        gap:document.documentElement.dir === 'rtl' ? rect.right - textRect.right : textRect.left - rect.left};
    }));
    for (const item of proseAlignment) {
      assert.equal(item.direction, locale === 'he' ? 'rtl' : 'ltr');
      assert.ok(Math.abs(item.gap) < 1, JSON.stringify(item));
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.screenshot({path:`${output}/${shared?'reader':'owner'}-${locale}-${width}-notes.png`,fullPage:true,animations:'disabled'});

    await page.locator("#tab-ask").click();
    await expect(panel.getByText("Live answer about the proposal.", {exact:true})).toBeVisible();
    await expect(panel.getByRole("textbox")).toHaveValue("Unsent follow-up");
    if (shared) {
      await page.evaluate(() => { window.flow.view='summary'; });
      await page.clock.runFor(3500);
      await expect(panel.getByRole("textbox")).toHaveCount(0);
      await expect(panel.getByText("Live answer about the proposal.", {exact:true})).toHaveCount(0);
      await page.evaluate(() => { window.flow.view='full'; });
      await page.clock.runFor(3500);
      await expect(panel.getByText("Live answer about the proposal.", {exact:true})).toBeVisible();
      await panel.getByRole("textbox").fill("Unsent follow-up");
    }
    await page.evaluate(() => {
      window.flow.stopped=true;
      window.source.dispatchEvent(new MessageEvent('status',{data:JSON.stringify({status:'capturing',saving_recording:true})}));
    });
    await page.clock.runFor(2000);
    const attempts = await page.evaluate(() => window.calls.filter(c=>c.path.endsWith('/assistant/events')).length);
    await page.clock.runFor(33000);
    assert.equal(await page.evaluate(() => window.calls.filter(c=>c.path.endsWith('/assistant/events')).length),attempts);
    if(locale==='en')await expect(panel).toContainText("Awaiting final transcript");
    await page.evaluate(() => {
      window.flow.status='ready';
      window.source.dispatchEvent(new MessageEvent('status',{data:JSON.stringify({status:'ready'})}));
    });
    await expect(panel.getByRole("textbox")).toHaveValue("Unsent follow-up");
    if(locale==='en')await expect(panel).toContainText("Final transcript ready");
    await panel.locator('button[type="submit"]:visible').click();
    await expect(panel.getByText("Final answer from the full transcript.", {exact:true})).toBeVisible();
    await expect(panel.getByText("Live answer about the proposal.", {exact:true})).toBeVisible();
    await page.screenshot({path:`${output}/${shared?'reader':'owner'}-${locale}-${width}-chat-final.png`,fullPage:true,animations:'disabled'});
    await page.locator("#tab-tasks").click();
    await expect(panel.locator("#live-tasks-title")).toHaveCount(0);
    await expect(panel.getByText("Final: send the approved proposal", {exact:true})).toBeVisible();
    if(!shared)await expect(panel.getByText("Manual: arrange a follow-up", {exact:true})).toBeVisible();
    assert.deepEqual(errors, []);
    console.log(`PASS ${shared?'reader':'owner'} ${locale} ${width}: live tasks/chat, corrections, persistence, saving and final handoff`);
    await page.close();
  }
} finally { await browser.close(); await new Promise(r=>server.close(r)); }

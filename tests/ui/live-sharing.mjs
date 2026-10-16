// Real shared views and hooks, fixture API. Never contacts a production service.
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";
import { createServer } from "node:http";
import { readFileSync, mkdirSync } from "node:fs";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import assert from "node:assert/strict";

const output = ".data/live-sharing-ui";
mkdirSync(output, { recursive: true });
const css = (await postcss([tailwind()]).process(readFileSync("src/app/globals.css", "utf8"), { from:"src/app/globals.css" })).css
  + readFileSync("src/components/meetings/LiveMeetingNotes.module.css", "utf8");
const compiled = await build({
  entryPoints:["tests/ui/live-sharing-entry.tsx"], bundle:true, write:false, platform:"browser", format:"esm", jsx:"automatic",
  define:{"process.env.NODE_ENV":'"development"',"process.env":"{}"},
  plugins:[{name:"fixture",setup(b) {
    b.onResolve({filter:/\.module\.css$/}, ({path})=>({path,namespace:"css-module"}));
    b.onLoad({filter:/.*/,namespace:"css-module"},()=>({loader:"js",contents:"export default new Proxy({}, {get:(_,k)=>String(k)});"}));
    b.onResolve({filter:/^next\/(link|navigation|image)$/},({path})=>({path,namespace:"mock"}));
    b.onResolve({filter:/^@\/lib\/store$/},()=>({path:"store",namespace:"mock"}));
    b.onLoad({filter:/.*/,namespace:"mock"},({path})=>({loader:"js",resolveDir:process.cwd(),contents:
      path==="next/link" ? "import React from 'react'; export default function Link({href,children,...p}){return React.createElement('a',{href,...p},children)}" :
      path==="next/image" ? "import React from 'react'; export default function Image({src,alt,width,height,className,style}){return React.createElement('img',{src:typeof src==='string'?src:src?.src,alt,width,height,className,style})}" :
      path==="next/navigation" ? "export const useRouter=()=>({push:()=>{}}); export const usePathname=()=>'/meetings/meeting-ui-test';" : `
        import { meetingFixture } from './tests/ui/meeting-detail-fixture';
        import { liveInsights } from './src/lib/live-insights';
        const store={signedIn:true,user:{id:'invited-reader',displayName:'Reader'},theme:'light',refreshSessions:async()=>{},set:()=>{}};
        export const useStore=()=>store;
        export const API='/api/v1';
        export class ApiError extends Error {constructor(status){super('fixture error');this.status=status;}}
        window.calls=[];
        window.shared={status:'capturing',view:'full',revoked:false,offline:false,notes:null,segments:[],started_at:new Date(Date.now()-60000).toISOString(),ended_at:null};
        const preview=()=>{
          const s=window.shared;
          return {status:s.status,view:s.view,active:s.status==='capturing'&&!s.ended_at,notes:s.notes,replace:true,live_available:true,
            segments:s.view==='summary'?[]:s.segments,insights:s.view==='summary'?null:liveInsights(s.segments,s)};
        };
        export async function api(path,options={}) {
          window.calls.push({path,method:options.method||'GET'});
          const s=window.shared;
          if(path==='/folders'||path==='/tags'||path.endsWith('/shares')) return {data:[]};
          if(s.revoked) throw new ApiError(404);
          if(s.offline) throw new ApiError(503);
          if(path.includes('?include=utterances')) {
            const d=meetingFixture(s.status==='ready'?'audio':'live');
            d.session.can_write=false;d.session.status=s.status;d.session.saving_recording=!!s.ended_at;d.view_level=s.view;
            d.media_url=null;
            if(d.summary)d.summary.overview='Final approved summary.';
            if(s.view==='summary'){d.utterances=[];d.utterance_count=0;}
            return d;
          }
          if(path.endsWith('/preview'))return preview();
          if(path.startsWith('/public/shares/'))return {
            title:'Product planning',session_title:'Product planning',started_at:s.started_at,language:'en',expires_at:null,
            status:s.status,view:s.view,range:null,clip_status:null,media_url:null,media_kind:'audio',participants:[],actions:[],
            summary:s.status==='ready'?{overview:'Final approved summary.',key_points:[],decisions:[],open_questions:[]}:null,
            utterances:[],preview:s.status==='ready'?null:preview(),
          };
          throw new Error('Unexpected or private API request: '+path);
        }
      `}));
  }}],
});
const server=createServer((req,res)=>{
  if(req.url==='/test.js'){res.writeHead(200,{'content-type':'text/javascript'});res.end(compiled.outputFiles[0].text);return;}
  if(req.url.startsWith('/brand/')) {
    const name=req.url.split('?')[0];
    if(!/^\/brand\/[a-zA-Z0-9._-]+$/.test(name)){res.writeHead(404);res.end();return;}
    try{res.writeHead(200,{'content-type':name.endsWith('.svg')?'image/svg+xml':'image/png'});res.end(readFileSync('public'+name));}catch{res.end();}
    return;
  }
  const he=req.url.includes('locale=he');
  res.writeHead(200,{'content-type':'text/html'});
  res.end(`<!doctype html><html lang="${he?'he':'en'}" dir="${he?'rtl':'ltr'}" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script type="module" src="/test.js"></script></body></html>`);
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const origin=`http://127.0.0.1:${server.address().port}`;
const browser=await chromium.launch({channel:'chromium',headless:true});
try {
  for(const mode of ['public','embed','invited'])for(const [locale,width] of [['en',1440],['he',390]]) {
    const page=await browser.newPage({viewport:{width,height:900}});
    const errors=[];
    page.on('pageerror',err=>errors.push(err.message));
    await page.route('**/*',r=>r.request().url().startsWith(origin)?r.continue():r.abort());
    await page.addInitScript(()=>{window.EventSource=class extends EventTarget{close(){}};});
    await page.clock.install({time:new Date('2026-10-17T09:00:00Z')});
    await page.goto(`${origin}/?mode=${mode}&locale=${locale}`);
    await expect(page.locator('#live-notes-heading')).toBeVisible();
    await page.evaluate(()=>{
      window.shared.notes={summary:'Draft: we reviewed the launch.',key_points:['Pilot launch on Friday'],decisions:[],action_items:[],open_questions:[],as_of_ms:10000,updated_at:new Date().toISOString(),revision:1};
      window.shared.segments=[{id:'one',start_ms:0,end_ms:10000,speaker:'Dana',text:'The pilot starts Friday.'}];
    });
    await page.clock.runFor(3200);
    await expect(page.getByText('Pilot launch on Friday',{exact:true})).toBeVisible();
    await expect(page.getByText('The pilot starts Friday.',{exact:true})).toBeAttached();
    await page.evaluate(()=>{
      window.shared.notes={...window.shared.notes,revision:2,key_points:['Pilot launch on Monday']};
      window.shared.segments[0].text='Correction: the pilot starts Monday.';
    });
    await page.clock.runFor(3200);
    await expect(page.getByText('Pilot launch on Monday',{exact:true})).toBeVisible();
    await expect(page.getByText('Correction: the pilot starts Monday.',{exact:true})).toBeAttached();
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
    await expect.poll(()=>page.locator('img').evaluateAll(imgs=>imgs.every(i=>i.complete&&i.naturalWidth>0))).toBe(true);
    await page.screenshot({path:`${output}/${mode}-${locale}-${width}.png`,fullPage:true,animations:'disabled'});
    await page.evaluate(()=>{window.shared.offline=true;});
    await page.clock.runFor(3200);
    await expect(page.getByText('Pilot launch on Monday',{exact:true})).toBeVisible();
    await page.evaluate(()=>{window.shared.offline=false;window.shared.view='summary';});
    await page.clock.runFor(3200);
    await expect(page.getByText('Correction: the pilot starts Monday.',{exact:true})).toHaveCount(0);
    await expect(page.getByText('Pilot launch on Monday',{exact:true})).toBeVisible();
    await page.evaluate(()=>{window.shared.status='captured';window.shared.ended_at=new Date().toISOString();});
    await page.clock.runFor(3200);
    await expect(page.getByText('Pilot launch on Monday',{exact:true})).toBeVisible();
    await page.evaluate(()=>{window.shared.status='ready';});
    await page.clock.runFor(3200);
    await expect(page.getByText('Final approved summary.',{exact:true})).toBeVisible();
    const forbidden=await page.evaluate(()=>window.calls.filter(c=>c.method!=='GET'||c.path.includes('/assistant/')||c.path.includes('/live?')));
    assert.deepEqual(forbidden,[],'shared viewers never access the private assistant or generate notes');
    await page.reload();
    await page.evaluate(()=>{
      window.shared.notes={summary:'Revoke this visible draft.',key_points:['Remove this shared point'],decisions:[],action_items:[],open_questions:[],as_of_ms:10000,updated_at:new Date().toISOString(),revision:1};
      window.shared.segments=[{id:'private',start_ms:0,end_ms:10000,speaker:'Dana',text:'Remove this shared caption.'}];
    });
    await page.clock.runFor(3200);
    await expect(page.getByText('Remove this shared point',{exact:true})).toBeVisible();
    await page.evaluate(()=>{window.shared.revoked=true;});
    await page.clock.runFor(3200);
    await expect(page.locator('#live-notes-heading')).toHaveCount(0);
    await expect(page.getByText('Pilot launch on Monday',{exact:true})).toHaveCount(0);
    await expect(page.getByText('Remove this shared point',{exact:true})).toHaveCount(0);
    await expect(page.getByText('Remove this shared caption.',{exact:true})).toHaveCount(0);
    assert.deepEqual(errors,[]);
    console.log(`PASS ${mode} ${locale} ${width}: live draft/captions, corrections, permissions, reconnect, final summary, revocation`);
    await page.close();
  }
} finally {
  await browser.close();
  await new Promise(r=>server.close(r));
}

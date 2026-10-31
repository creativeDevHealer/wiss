import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMarketingConsent, marketingPage, metaEventUrl, trackMarketing, isConfirmedTrial } from "../../src/lib/marketing";

const now = Date.now();
test("advertising permission is separate, explicit and expires", () => {
  for (const value of [null, "", "yes", `v1.p1.${Math.floor(now/1000)}`, "v1.1.1", `v1.1.${Math.floor(now/1000)+86400}`]) assert.equal(parseMarketingConsent(value, now), null);
  assert.equal(parseMarketingConsent(`v1.0.${Math.floor(now/1000)}`, now), false);
  assert.equal(parseMarketingConsent(`v1.1.${Math.floor(now/1000)}`, now), true);
});
test("private routes, query strings and tokens cannot enter the pixel URL", () => {
  for (const path of ["/meetings/private-id", "/live/secret", "/share/token", "/register?email=private@example.com", "/onboarding?trial=paid", "/#private", "https://evil.example/"]) {
    assert.equal(marketingPage(path), null);
    assert.equal(metaEventUrl("PageView", path), null);
  }
  const url = new URL(metaEventUrl("PageView", "/register", now)!);
  assert.equal(url.origin, "https://www.facebook.com");
  assert.equal(url.searchParams.get("id"), "3473514812844970");
  assert.deepEqual([...url.searchParams.keys()].sort(), ["dl", "ev", "id", "noscript", "ts"]);
  assert.equal(url.searchParams.get("dl"), "https://app.wiss.co.il/register");
  // The landing alone is served from the bare domain.
  assert.equal(new URL(metaEventUrl("PageView", "/", now)!).searchParams.get("dl"), "https://wiss.co.il/");
});
test("a click, failed payment, active subscription or expired trial is not StartTrial", () => {
  for (const subscription of [null, undefined, {}, {status:"active",trial_end:new Date(now+86400000).toISOString()}, {status:"incomplete"}, {status:"trialing",trial_end:new Date(now-1000).toISOString()}]) assert.equal(isConfirmedTrial(subscription, now), false);
  assert.equal(isConfirmedTrial({status:"trialing",trial_end:new Date(now+86400000).toISOString()}, now), true);
});
test("no image request without consent; approved requests have no referrer and conversions deduplicate", () => {
  const originals = Object.getOwnPropertyDescriptors(globalThis);
  const storage = new Map<string,string>();
  const images: Array<{src:string;referrerPolicy:string;onload:()=>void;onerror:()=>void}> = [];
  const cookieJar = new Map<string, string>();
  const documentMock = {
    get cookie() { return [...cookieJar].map(([k,v])=>`${k}=${v}`).join("; "); },
    set cookie(value: string) { const [pair] = value.split(";"); const split = pair.indexOf("="); cookieJar.set(pair.slice(0,split),pair.slice(split+1)); },
  };
  Object.defineProperty(globalThis, "document", {configurable:true,value:documentMock});
  Object.defineProperty(globalThis, "location", {configurable:true,value:{hostname:"app.wiss.co.il",search:"?fbclid=real_click_12345&email=private@example.com"}});
  Object.defineProperty(globalThis, "localStorage", {configurable:true,value:{getItem:(k:string)=>storage.get(k)??null,setItem:(k:string,v:string)=>storage.set(k,v)}});
  Object.defineProperty(globalThis, "Image", {configurable:true,value:class {src="";referrerPolicy="";onload=()=>{};onerror=()=>{};constructor(){images.push(this);}}});
  try {
    assert.equal(trackMarketing("StartTrial", "/onboarding", "account:trial"), false);
    assert.equal(images.length, 0);
    documentMock.cookie = `wiss_marketing=v1.1.${Math.floor(now/1000)}`;
    assert.equal(trackMarketing("StartTrial", "/onboarding", "account:trial"), true);
    assert.equal(trackMarketing("StartTrial", "/onboarding", "account:trial"), false);
    assert.equal(images.length, 1);
    assert.equal(images[0].referrerPolicy, "no-referrer");
    assert.equal(images[0].src.includes("account"), false);
    const trackingUrl = new URL(images[0].src);
    assert.match(trackingUrl.searchParams.get("fbp")!, /^fb\.1\.\d+\.\d+$/);
    assert.match(trackingUrl.searchParams.get("fbc")!, /\.real_click_12345$/);
    assert.equal(images[0].src.includes("private"), false);
    images[0].onload();
    assert.ok(storage.get("wiss.marketing.sent"));
    documentMock.cookie = `wiss_marketing=v1.0.${Math.floor(now/1000)}`;
    assert.equal(trackMarketing("PageView", "/"), false);
    assert.equal(images.length, 1);
  } finally {
    for (const key of ["document","location","localStorage","Image"]) {
      if (originals[key]) Object.defineProperty(globalThis,key,originals[key]); else Reflect.deleteProperty(globalThis,key);
    }
  }
});

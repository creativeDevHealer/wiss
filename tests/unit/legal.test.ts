import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { PREFERENCE_KEYS } from "../../src/lib/consent";
import { STORAGE_KEYS, parseRegions, storageInventory, subprocessors, supabaseAuthCookie } from "../../src/lib/legal";

const SRC = path.join(process.cwd(), "src");

function* files(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name !== "api") yield* files(full);
    } else if (/\.(ts|tsx)$/.test(name) && !name.includes(".tmp.")) yield full;
  }
}

/**
 * NFR-044: every mechanism is named. Any `wiss…` string literal in a file that
 * touches localStorage, sessionStorage or IndexedDB is treated as a storage key
 * and must appear in the disclosure on /privacy.
 */
test("every browser-storage key used in src is disclosed", () => {
  const disclosed = new Set<string>(STORAGE_KEYS);
  const undisclosed: string[] = [];
  for (const file of files(SRC)) {
    const text = readFileSync(file, "utf8");
    if (!/localStorage|sessionStorage|indexedDB/.test(text)) continue;
    for (const m of text.matchAll(/["'`](wiss[._-][A-Za-z0-9._-]+)["'`]/g)) {
      if (!disclosed.has(m[1])) undisclosed.push(`${path.relative(SRC, file)}: ${m[1]}`);
    }
  }
  assert.deepEqual(undisclosed, []);
});

test("every preference key is disclosed as a preference", () => {
  const inventory = storageInventory("https://abcd1234.supabase.co");
  for (const key of PREFERENCE_KEYS) {
    const row = inventory.find((r) => r.name.split(/,\s*/).includes(key));
    assert.ok(row, `${key} is in the inventory`);
    assert.equal(row.category, "preference", key);
  }
});

test("the sign-in cookie is named from the configured project, as @supabase/ssr names it", () => {
  assert.equal(supabaseAuthCookie("https://abcd1234.supabase.co"), "sb-abcd1234-auth-token");
  assert.equal(supabaseAuthCookie("http://127.0.0.1:54321"), "sb-127-auth-token");
  assert.equal(supabaseAuthCookie(null), null);
  assert.ok(storageInventory("https://abcd1234.supabase.co")[0].name.startsWith("sb-abcd1234-auth-token"));
});

test("the sub-processor list is complete (NFR-041)", () => {
  const keys = subprocessors({}).map((s) => s.key);
  for (const required of [
    "hosting",
    "supabase",
    "vexa",
    "meetstream",
    "attendee",
    "skribby",
    "openai",
    "deepgram",
    "resend",
    "meta",
    "stripe",
    "google",
    "microsoft",
    "zoom",
  ]) {
    assert.ok(keys.includes(required), required);
  }
  assert.equal(keys[0], "hosting", "the application's own host comes first");
});

test("configuration decides locations and which providers are active", () => {
  const list = subprocessors({
    hostingProvider: "Vercel",
    hostingRegion: "fra1",
    dataRegion: "AWS eu-central-1",
    regions: "vexa=EU (Germany)",
    botProvider: "vexa",
    asrProvider: "deepgram",
    whatsappProvider: "twilio",
    microsoftConfigured: true,
  });
  const by = new Map(list.map((s) => [s.key, s]));
  assert.equal(by.get("hosting")?.name, "Vercel");
  assert.equal(by.get("hosting")?.location, "fra1");
  assert.equal(by.get("supabase")?.location, "AWS eu-central-1");
  assert.equal(by.get("vexa")?.location, "EU (Germany)");
  assert.equal(by.get("vexa")?.active, true);
  assert.equal(by.get("deepgram")?.active, true);
  assert.equal(by.get("twilio")?.active, true);
  assert.equal(by.get("meta")?.active, false);
  assert.equal(by.get("microsoft")?.active, true);
  // Not configured means stated as missing, never guessed.
  assert.equal(subprocessors({}).find((s) => s.key === "vexa")?.location, null);
  assert.equal(subprocessors({}).find((s) => s.key === "microsoft")?.active, false);
  assert.equal(subprocessors({}).find((s) => s.key === "microsoft")?.location, null);
  assert.deepEqual([...parseRegions("a=x, b = y ,bad,=z")], [["a", "x"], ["b", "y"]]);
});

test("MeetStream replaces Vexa in the active processor disclosure", () => {
  const list = subprocessors({ botProvider: "meetstream", regions: "meetstream=EU" });
  assert.equal(list.find((s) => s.key === "meetstream")?.active, true);
  assert.equal(list.find((s) => s.key === "meetstream")?.location, "EU");
  assert.equal(list.find((s) => s.key === "vexa")?.active, false);
});

test("Skribby replaces Attendee in the active processor disclosure", () => {
  const list = subprocessors({ botProvider: "skribby", regions: "skribby=EU" });
  assert.equal(list.find((s) => s.key === "skribby")?.active, true);
  assert.equal(list.find((s) => s.key === "skribby")?.location, "EU");
  assert.equal(list.find((s) => s.key === "attendee")?.active, false);
});

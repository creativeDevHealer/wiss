/**
 * NFR-012 as a design-token test (§18.4): "Contrast is checked as a design-token
 * unit test, so a palette change cannot quietly break it in either theme."
 *
 * Reads src/app/globals.css, resolves every custom property for the light theme
 * (@theme + :root) and the dark theme (the same, overridden by the dark block),
 * and checks the pairs the interface actually draws:
 *
 *   text      ≥ 4.5:1   every text token on every surface text sits on
 *   status    ≥ 4.5:1   a status colour on its own soft tint (pills, notices)
 *   filled    ≥ 4.5:1   white on a filled button or badge
 *   boundary  ≥ 3:1     a control's edge, and the focus ring, against its ground
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

const css = readFileSync(path.join(process.cwd(), "src", "app", "globals.css"), "utf8");

function blockAfter(selector: string, from = 0): string {
  const at = css.indexOf(selector, from);
  assert.ok(at >= 0, `globals.css has ${selector}`);
  const open = css.indexOf("{", at);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) return css.slice(open + 1, i);
  }
  throw new Error(`unclosed block after ${selector}`);
}

function declarations(block: string): Map<string, string> {
  const out = new Map<string, string>();
  const clean = block.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const m of clean.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) out.set(m[1], m[2].trim());
  return out;
}

const theme = declarations(blockAfter("@theme {"));
const root = declarations(blockAfter(":root {"));
const darkMedia = declarations(blockAfter(':root:not([data-theme="light"]) {'));
const darkExplicit = declarations(blockAfter(':root[data-theme="dark"] {'));

const light = new Map([...theme, ...root]);
const dark = new Map([...theme, ...root, ...darkMedia]);

function resolve(vars: Map<string, string>, name: string, seen = new Set<string>()): string {
  const raw = vars.get(name);
  assert.ok(raw, `--${name} is defined`);
  const ref = /^var\(--([\w-]+)\)$/.exec(raw);
  if (!ref) return raw;
  assert.ok(!seen.has(name), `--${name} is not circular`);
  seen.add(name);
  return resolve(vars, ref[1], seen);
}

function luminance(hex: string): number {
  let h = hex.replace("#", "");
  if (h.length === 3) h = [...h].map((c) => c + c).join("");
  assert.match(h, /^[0-9a-f]{6}$/i, `${hex} is a hex colour`);
  const [r, g, b] = [0, 2, 4].map((i) => {
    const v = Number.parseInt(h.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function ratio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const TEXT = ["ink", "ink-2", "muted", "faint", "link-quiet", "landing-ink", "landing-quiet", "landing-panel-ink", "accent-brand", "accent-brand-strong", "color-ok", "color-warn", "color-danger"];
const GROUNDS = ["surface", "page", "sunken", "field-bg"];
const STATUS: [string, string][] = [
  ["color-ok", "color-ok-soft"],
  ["color-warn", "color-warn-soft"],
  ["color-danger", "color-danger-soft"],
  ["accent-brand", "tint-brand"],
];
const FILLED = ["color-brand-600", "color-ok-solid", "color-warn-solid", "color-danger-solid"];
const BOUNDARY: [string, string[]][] = [
  ["line-strong", ["surface", "page", "sunken", "field-bg"]],
  ["color-brand-500", ["surface", "page"]],
];

for (const [label, vars] of [
  ["light", light],
  ["dark", dark],
] as const) {
  test(`${label}: text tokens reach 4.5:1 on every ground`, () => {
    for (const fg of TEXT) {
      for (const bg of GROUNDS) {
        const r = ratio(resolve(vars, fg), resolve(vars, bg));
        assert.ok(r >= 4.5, `--${fg} on --${bg}: ${r.toFixed(2)}:1`);
      }
    }
  });

  test(`${label}: status colours reach 4.5:1 on their own tints`, () => {
    for (const [fg, bg] of STATUS) {
      const r = ratio(resolve(vars, fg), resolve(vars, bg));
      assert.ok(r >= 4.5, `--${fg} on --${bg}: ${r.toFixed(2)}:1`);
    }
  });

  test(`${label}: white text on filled controls reaches 4.5:1`, () => {
    for (const bg of FILLED) {
      const r = ratio("#ffffff", resolve(vars, bg));
      assert.ok(r >= 4.5, `white on --${bg}: ${r.toFixed(2)}:1`);
    }
    const amber = ratio(resolve(vars, "color-ink"), resolve(vars, "color-amber-cta"));
    assert.ok(amber >= 4.5, `ink on the amber CTA: ${amber.toFixed(2)}:1`);
  });

  test(`${label}: control boundaries and the focus ring reach 3:1`, () => {
    for (const [fg, grounds] of BOUNDARY) {
      for (const bg of grounds) {
        const r = ratio(resolve(vars, fg), resolve(vars, bg));
        assert.ok(r >= 3, `--${fg} against --${bg}: ${r.toFixed(2)}:1`);
      }
    }
  });
}

test("both dark blocks define the same values (system preference and explicit toggle)", () => {
  // Compared as values, not as text: the two blocks are indented differently.
  const norm = (v: string | undefined) => v?.replace(/\s+/g, " ").replace(/\(\s/g, "(").replace(/\s\)/g, ")").trim();
  for (const [name, value] of darkMedia) {
    assert.equal(norm(darkExplicit.get(name)), norm(value), `--${name} differs between the two dark blocks`);
  }
  for (const name of darkExplicit.keys()) assert.ok(darkMedia.has(name), `--${name} missing from the media-query block`);
});

test("the weight classes map onto cuts that exist (NFR-003)", () => {
  for (const [name, value] of [
    ["font-weight-medium", "400"],
    ["font-weight-semibold", "700"],
    ["font-weight-bold", "700"],
    ["font-weight-extrabold", "700"],
  ]) {
    assert.equal(theme.get(name), value, `--${name}`);
  }
});

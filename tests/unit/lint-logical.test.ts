import { test } from "node:test";
import assert from "node:assert/strict";
import { lintSource } from "../../scripts/lint-logical.mjs";

type Finding = { line: number; rule: string; text: string };
const tsx = (src: string): Finding[] => lintSource(src, "x.tsx");
const css = (src: string): Finding[] => lintSource(src, "x.css");

test("physical Tailwind utilities are findings", () => {
  const found = tsx(`<div className="ml-2 ps-3 hover:right-4 text-left rounded-l-lg border-r md:pl-[3px]" />`);
  assert.deepEqual(
    found.map((f) => f.text),
    ["ml-2", "hover:right-4", "text-left", "rounded-l-lg", "border-r", "md:pl-[3px]"],
  );
});

test("logical utilities are not", () => {
  assert.deepEqual(tsx(`<div className="ms-2 pe-3 start-0 end-4 text-start text-end rounded-s border-e -translate-x-1/2 rtl:translate-x-1/2" />`), []);
});

test("physical inline styles are findings; logical ones are not", () => {
  assert.equal(tsx(`<div style={{ top: 0, left: pos.left }} />`).length, 1);
  assert.equal(tsx(`<div style={{ top: 0, insetInlineStart: 4, marginInlineEnd: 2 }} />`).length, 0);
  assert.equal(tsx(`el.style.marginLeft = "4px";`).length, 1);
});

test("CSS declarations", () => {
  assert.equal(css(`.a { margin-left: 4px; }`).length, 1);
  assert.equal(css(`.a { left: 0; }`).length, 1);
  assert.equal(css(`.a { text-align: right; }`).length, 1);
  assert.equal(css(`.a { margin-inline-start: 4px; inset-inline-end: 0; text-align: start; }`).length, 0);
});

test("comments are not code", () => {
  assert.deepEqual(tsx(`// the old ml-3 was wrong\nconst x = 1; /* text-left */`), []);
  assert.deepEqual(css(`/* margin-left: 4px */ .a { color: red; }`), []);
});

test("a waiver needs a reason", () => {
  assert.deepEqual(css(`.a {\n  /* lint-logical-ignore: paired with the [dir=rtl] rule below */\n  transform-origin: left center;\n}`), []);
  const bare = css(`.a {\n  /* lint-logical-ignore */\n  transform-origin: left center;\n}`);
  assert.ok(bare.some((f) => f.rule === "waiver without a reason"));
});

test("findings carry the right line number", () => {
  const found = tsx(`const a = 1;\n\nconst b = <p className="mr-4" />;`);
  assert.equal(found[0]?.line, 3);
});

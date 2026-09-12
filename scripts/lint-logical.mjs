#!/usr/bin/env node
/**
 * Logical-properties lint. NFR-002, §18.3
 *
 * "All layout must be logical-property based (start/end, not left/right) so an
 * LTR locale is a configuration change, not a rebuild." This fails on physical
 * left/right anywhere in src:
 *
 *   Tailwind   ml-* mr-* pl-* pr-* scroll-m[lr]-* scroll-p[lr]-* left-* right-*
 *              text-left text-right rounded-[lr]* rounded-[tb][lr]* border-[lr]*
 *              float-/clear-left|right  object-/origin-/bg-…left|right
 *              and arbitrary properties such as [margin-left:…] or [left:…]
 *   CSS        margin-/padding-/border-/scroll-margin-/scroll-padding-left|right,
 *              left: / right:, text-align, float, clear, transform-origin with
 *              left|right, border-*-left|right-radius
 *   TSX style  style={{ left, right, marginLeft, paddingRight, borderLeft…,
 *              textAlign: "left" }} and el.style.left = …
 *
 * Use ms-/me-/ps-/pe-/start-/end-/text-start/text-end and inset-inline,
 * margin-inline-start, border-inline-end… instead.
 *
 * A genuinely physical case — a transform that is paired with a [dir="rtl"]
 * override, a measurement read from getBoundingClientRect — is waived by a
 * comment on the same or the previous line that gives the reason:
 *     // lint-logical-ignore: <why this is direction-safe>
 * A waiver without a reason is itself a finding.
 *
 *   node scripts/lint-logical.mjs            scan src/
 *   node scripts/lint-logical.mjs <paths…>   scan files or directories
 */
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXTENSIONS = new Set([".ts", ".tsx", ".css", ".js", ".jsx", ".mjs"]);
const SKIP_DIRS = new Set(["node_modules", ".next", "api"]); // src/app/api is generated route glue

// --- Tailwind utility tokens ------------------------------------------------
const UTILITY_RULES = [
  [/^(m[lr]|p[lr]|scroll-m[lr]|scroll-p[lr])-/, "physical margin/padding — use ms-/me-/ps-/pe-"],
  [/^(left|right)-/, "physical inset — use start-/end-"],
  [/^text-(left|right)$/, "physical alignment — use text-start/text-end"],
  [/^rounded-(l|r|tl|tr|bl|br)(-|$)/, "physical corner — use rounded-s/e/ss/se/es/ee"],
  [/^border-(l|r)(-|$)/, "physical border — use border-s/border-e"],
  [/^(float|clear)-(left|right)$/, "physical float — use float-start/float-end"],
  [/^(object|origin|bg)-(left|right|top-left|top-right|bottom-left|bottom-right|left-top|right-top|left-bottom|right-bottom)$/, "physical position"],
  [/^\[(margin|padding|border|scroll-margin|scroll-padding)-(left|right)[:-]/, "physical arbitrary property"],
  [/^\[(left|right):/, "physical arbitrary inset"],
  [/^\[text-align:(left|right)\]$/, "physical arbitrary alignment"],
];

// --- CSS declarations -------------------------------------------------------
const CSS_RULES = [
  [/(^|[\s;{])(margin|padding|border|scroll-margin|scroll-padding)-(left|right)(-[a-z]+)?\s*:/, "physical property"],
  [/(^|[\s;{])(left|right)\s*:/, "physical inset — use inset-inline-start/end"],
  [/(^|[\s;{])text-align\s*:\s*(left|right)\b/, "physical alignment — use start/end"],
  [/(^|[\s;{])(float|clear)\s*:\s*(left|right)\b/, "physical float — use inline-start/end"],
  [/(^|[\s;{])transform-origin\s*:[^;]*\b(left|right)\b/, "physical transform origin"],
  [/(^|[\s;{])border-(top|bottom)-(left|right)-radius\s*:/, "physical corner — use border-start-start-radius…"],
];

// --- TSX inline styles ------------------------------------------------------
const STYLE_KEYS = /\b(left|right|marginLeft|marginRight|paddingLeft|paddingRight|borderLeft\w*|borderRight\w*|scrollMarginLeft|scrollMarginRight|scrollPaddingLeft|scrollPaddingRight)\s*:/;
const STYLE_ALIGN = /\btextAlign\s*:\s*["'](left|right)["']/;
const STYLE_ASSIGN = /\.style\.(left|right|marginLeft|marginRight|paddingLeft|paddingRight|borderLeft\w*|borderRight\w*)\s*=/;

/**
 * Replaces comments with spaces (newlines kept, so line numbers survive) and
 * returns the string literals separately. A small state machine rather than a
 * regex, because a URL inside a string must not open a comment.
 */
export function scan(source) {
  let code = "";
  const strings = []; // { value, line }
  let line = 1;
  let i = 0;
  const n = source.length;
  while (i < n) {
    const c = source[i];
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      while (i < n && source[i] !== "\n") {
        code += " ";
        i++;
      }
      continue;
    }
    if (c === "/" && next === "*") {
      code += "  ";
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") line++;
        code += source[i] === "\n" ? "\n" : " ";
        i++;
      }
      code += "  ";
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      const startLine = line;
      let value = "";
      code += c;
      i++;
      while (i < n && source[i] !== quote) {
        if (source[i] === "\\" && i + 1 < n) {
          value += source[i] + source[i + 1];
          code += source[i] + source[i + 1];
          i += 2;
          continue;
        }
        if (source[i] === "\n") {
          if (quote !== "`") break; // unterminated ordinary string: stop at the line end
          line++;
        }
        value += source[i];
        code += source[i];
        i++;
      }
      if (i < n && source[i] === quote) {
        code += quote;
        i++;
      }
      strings.push({ value, line: startLine });
      continue;
    }
    if (c === "\n") line++;
    code += c;
    i++;
  }
  return { code, strings };
}

/** The utility without its variants (hover:, md:, rtl:, [&_x]:), important marker or negative sign. */
export function bareUtility(token) {
  let t = token.replace(/^!|!$/g, "");
  // Strip variant prefixes. A variant may itself contain brackets with colons.
  const variant = /^(?:\[[^\]]*\]|[A-Za-z0-9_@\-/.*&>~+=()#%]+):/;
  while (variant.test(t) && !/^\[[a-z-]+:[^\]]*\]$/.test(t)) t = t.replace(variant, "");
  return t.replace(/^-/, "");
}

/** Findings for one file's text. Exported for tests. */
export function lintSource(source, file) {
  const findings = [];
  const rawLines = source.split("\n");
  const waived = (lineNo) => {
    for (const l of [rawLines[lineNo - 1], rawLines[lineNo - 2]]) {
      if (l && /lint-logical-ignore/.test(l)) {
        if (!/lint-logical-ignore\s*:\s*\S/.test(l)) {
          findings.push({ file, line: lineNo, rule: "waiver without a reason", text: l.trim() });
        }
        return true;
      }
    }
    return false;
  };

  const ext = path.extname(file);
  if (ext === ".css") {
    const { code } = scan(source);
    code.split("\n").forEach((text, idx) => {
      for (const [re, rule] of CSS_RULES) {
        if (re.test(text) && !waived(idx + 1)) {
          findings.push({ file, line: idx + 1, rule, text: text.trim() });
          break;
        }
      }
    });
    return findings;
  }

  const { code, strings } = scan(source);
  for (const s of strings) {
    // Only literals that look like class lists: several tokens, or one utility-shaped token.
    for (const token of s.value.split(/\s+/).filter(Boolean)) {
      const bare = bareUtility(token);
      for (const [re, rule] of UTILITY_RULES) {
        if (re.test(bare)) {
          const offset = s.value.slice(0, s.value.indexOf(token)).split("\n").length - 1;
          const lineNo = s.line + offset;
          if (!waived(lineNo)) findings.push({ file, line: lineNo, rule, text: token });
          break;
        }
      }
    }
  }

  // Inline style objects: look inside every style={{ … }} (no nested braces in practice).
  const styleBlock = /style=\{\{([^}]*)\}\}/g;
  for (const m of code.matchAll(styleBlock)) {
    const startLine = code.slice(0, m.index).split("\n").length;
    const body = m[1];
    body.split("\n").forEach((text, idx) => {
      if ((STYLE_KEYS.test(text) || STYLE_ALIGN.test(text)) && !waived(startLine + idx)) {
        findings.push({ file, line: startLine + idx, rule: "physical inline style — use insetInlineStart/marginInlineStart…", text: text.trim() });
      }
    });
  }
  code.split("\n").forEach((text, idx) => {
    if (STYLE_ASSIGN.test(text) && !waived(idx + 1)) {
      findings.push({ file, line: idx + 1, rule: "physical style assignment", text: text.trim() });
    }
  });
  return findings;
}

async function* files(target) {
  const info = await stat(target);
  if (info.isFile()) {
    if (EXTENSIONS.has(path.extname(target))) yield target;
    return;
  }
  for (const entry of await readdir(target, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) && target.endsWith(path.join("src", "app")) === (entry.name === "api")) continue;
      if (entry.name === "node_modules" || entry.name === ".next") continue;
      yield* files(path.join(target, entry.name));
    } else if (EXTENSIONS.has(path.extname(entry.name)) && !entry.name.includes(".tmp.")) {
      yield path.join(target, entry.name);
    }
  }
}

async function main() {
  const targets = process.argv.slice(2);
  const roots = targets.length ? targets.map((t) => path.resolve(t)) : [path.join(root, "src")];
  const all = [];
  let scanned = 0;
  for (const target of roots) {
    for await (const file of files(target)) {
      scanned++;
      all.push(...lintSource(await readFile(file, "utf8"), path.relative(root, file)));
    }
  }
  if (all.length) {
    console.error(`\n${all.length} physical left/right use(s) in ${scanned} files (NFR-002):\n`);
    for (const f of all) console.error(`  ${f.file}:${f.line}  ${f.rule}  ${f.text.slice(0, 90)}`);
    console.error(
      "\nUse logical properties (ms-/me-/ps-/pe-/start-/end-/text-start/text-end, inset-inline-*, margin-inline-*).\n" +
        "A deliberate, direction-safe exception takes `lint-logical-ignore: <reason>` on the line or the one above.\n",
    );
    process.exit(1);
  }
  console.log(`lint-logical: ${scanned} files, no physical left/right`);
}

// No top-level await: the tests load this file through require(), which
// cannot load a module that awaits at the top level.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

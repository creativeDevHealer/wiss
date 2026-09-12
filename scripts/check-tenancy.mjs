#!/usr/bin/env node
/**
 * Static tenancy check. §5.3, §23.3
 *
 * The service pool runs without row-level security, so a query on it has no
 * tenant boundary except the one it writes itself. This fails the build on any
 * withService / withServiceTx / withWorkspace call that does not say — in a
 * comment inside the call or on the three lines above it — how its tenant is
 * bounded:
 *
 *   "Tenant predicate: …"   the query carries an explicit workspace / id scope
 *   "Service pool: …"       why the service credential is needed, and its scope
 *   "tenancy: exempt …"     cross-tenant by design (a sweep, a metric), with why
 *
 * withWorkspace is included because it runs on the same pool and its setting
 * restricts nothing (db.ts); a bare "§5.3" is not accepted, because a nearby
 * reference to the rule is not a statement about this query.
 *
 * The check cannot prove a predicate is correct — review does that. What it
 * does is make an unexamined service-pool query impossible to merge silently,
 * which is how a missing predicate usually gets in.
 *
 *   node scripts/check-tenancy.mjs
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(root, "src", "lib", "server");
const ANNOTATION = /Tenant predicate\b|Service pool\b|tenancy: exempt/i;
const CALL = /\bwith(?:Service(?:Tx)?|Workspace)\s*\(/g;
const LOOKBEHIND_LINES = 3;

async function* sourceFiles(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(full);
    else if (/\.tsx?$/.test(entry.name)) yield full;
  }
}

/** The call's argument text, "(" to its matching ")". Good enough for this code. */
function callText(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "(") depth++;
    else if (src[i] === ")" && --depth === 0) return src.slice(open, i + 1);
  }
  return src.slice(open);
}

const findings = [];
let calls = 0;

for await (const file of sourceFiles(SRC)) {
  const src = await readFile(file, "utf8");
  const lines = src.split("\n");
  for (const match of src.matchAll(CALL)) {
    const at = match.index;
    const lineNo = src.slice(0, at).split("\n").length;
    const line = lines[lineNo - 1];
    // Definitions, imports and mentions in comments are not calls.
    if (/function\s+with(?:Service|Workspace)|import\s|^\s*(\*|\/\/)/.test(line)) continue;
    calls++;
    const body = callText(src, at + match[0].length - 1);
    const before = lines.slice(Math.max(0, lineNo - 1 - LOOKBEHIND_LINES), lineNo).join("\n");
    if (!ANNOTATION.test(body) && !ANNOTATION.test(before)) {
      findings.push(`${path.relative(root, file)}:${lineNo}  ${line.trim().slice(0, 100)}`);
    }
  }
}

if (findings.length) {
  console.error(`\n${findings.length} of ${calls} service-pool calls lack a tenancy annotation (§5.3):\n`);
  for (const f of findings) console.error(`  ${f}`);
  console.error(
    '\nAdd "Tenant predicate: …" naming the scope, or "tenancy: exempt — <why>" for a deliberate cross-tenant query.\n',
  );
  process.exit(1);
}
console.log(`tenancy check: all ${calls} service-pool calls are annotated`);

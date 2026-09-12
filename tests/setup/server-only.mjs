/**
 * Test-run shim for `import "server-only"`.
 *
 * Next.js resolves that import to an empty module when it builds server code
 * and to a throwing one for client bundles. Under node:test + tsx there is no
 * bundler, and the package is not installed at the top level of node_modules,
 * so the import would fail before a single assertion ran. This hook resolves it
 * to Next's own empty module — the same thing Next does for server code.
 *
 *   npx tsx --import ./tests/setup/server-only.mjs --test tests/unit/*.test.ts
 *
 * module.registerHooks is synchronous and applies to require() and import
 * alike (Node 22.15+ / 23.5+).
 */
import { registerHooks } from "node:module";

const empty = new URL("../../node_modules/next/dist/compiled/server-only/empty.js", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: empty, format: "commonjs", shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

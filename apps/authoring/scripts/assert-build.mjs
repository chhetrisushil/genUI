// Build assertion for the authoring app (slice 6.2 / A5): `vite build` succeeding is not enough.
//
// The browser may import ONLY browser-safe entries of the loom family (`@loomwork/ui-core/browser`,
// `@loomwork/ui-hydration/client`, `@loomwork/ui-renderer-lit`). A value import of the `@loomwork/ui-core` MAIN
// entry reaches `node:crypto`, which Vite externalizes with a warning and which breaks at runtime
// the moment the code runs. So this script fails the build when
//   1. the build log carries Vite's "externalized for browser compatibility" warning, or
//   2. any emitted chunk references a Node builtin or Vite's browser-external stub, or
//   3. any chunk contains provider content (a domain tool id, a Named reshaper key, a reshape
//      script's source): the public page and the preview never carry a provider.
// Usage: `node scripts/assert-build.mjs [logfile]` (the optional log is the captured `vite build`
// output; `pnpm build` runs the check on the files alone, and the unit test feeds it a log).
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const BUILTIN =
  /["'`]node:(crypto|fs|path|http|https|net|os|child_process|stream|url|util|zlib|buffer|events|module|worker_threads|assert|tls|dns|vm)["'`]/;
export const EXTERNAL_STUB = /__vite-browser-external|Module "node:[a-z_/]+" has been externalized/;
export const EXTERNALIZED_WARNING = /externalized for browser compatibility/;
const TOOL_ID =
  /\b(sales\.(summary|revenue_timeseries|revenue_by_region|top_products|forecast)|inventory\.(levels|timeseries)|products\.list|regions\.list)\b/;
const NAMED_RESHAPER = /\b(sales|inventory|products|regions)\.[a-z_]+\|[a-z_]+\b/;
const RESHAPE_SCRIPT = /input\.(items|rows|buckets)\b/;

/** The problems with `files` (name -> text) and an optional build `log`. Empty = clean. */
export function problemsOf(files, log = "") {
  const out = [];
  if (EXTERNALIZED_WARNING.test(log))
    out.push("the build log carries a Vite 'externalized for browser compatibility' warning");
  for (const [name, text] of Object.entries(files)) {
    for (const [what, re] of [
      ["a Node builtin import", BUILTIN],
      ["Vite's browser-external stub", EXTERNAL_STUB],
      ["a domain tool id", TOOL_ID],
      ["a Named reshaper key", NAMED_RESHAPER],
      ["a reshape script's source", RESHAPE_SCRIPT],
    ]) {
      const hit = re.exec(text);
      if (hit) out.push(`${name} contains ${what}: ${hit[0]}`);
    }
  }
  return out;
}

function chunks(dist) {
  const assets = join(dist, "assets");
  const files = {};
  for (const f of readdirSync(assets)) {
    if (!f.endsWith(".js")) continue;
    const p = join(assets, f);
    if (statSync(p).isFile()) files[f] = readFileSync(p, "utf8");
  }
  return files;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dist = resolve(dirname(fileURLToPath(import.meta.url)), "../dist");
  const files = chunks(dist);
  if (Object.keys(files).length === 0) {
    console.error("assert-build: no chunks in dist/assets — did the build run?");
    process.exit(1);
  }
  const log = process.argv[2] ? readFileSync(process.argv[2], "utf8") : "";
  const problems = problemsOf(files, log);
  if (problems.length > 0) {
    console.error(
      `assert-build: the authoring bundle is not browser-clean:\n  ${problems.join("\n  ")}`
    );
    process.exit(1);
  }
  console.log(
    `assert-build: ${Object.keys(files).length} chunks, no Node builtin, no provider content`
  );
}

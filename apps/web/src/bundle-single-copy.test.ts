// @vitest-environment node
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type InlineConfig, type Rollup, build } from "vite";
import { describe, expect, it } from "vitest";

// The dual-package hazard. loom and loom-ui publish BOTH a CommonJS build (`dist/*.js`, for Node)
// and an ESM build (`dist/esm/*.js`, for bundlers) of the same sources. A browser bundle that
// reaches one package through the `import` condition and another through `require`/`default`
// (or a deep import that skips `exports`) would inline TWO copies of the package: two registries,
// two `instanceof` worlds, double the bytes, and state that silently stops being shared. This
// walks the module graph the bundler actually produced and asserts, for every loom-family
// package, that (1) every module came from its ESM build and (2) no source file is present twice.

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, "..");
const authoringRoot = resolve(here, "../../authoring");

/** `<repo>/packages/core/dist/esm/foo.js` -> { pkg: "<repo>/packages/core", esm: true, rel: "foo" } */
const LOOM_MODULE =
  /^(.*?[\\/](?:loom|loom-ui)[\\/](?:packages|plugins)[\\/][^\\/]+)[\\/]dist[\\/](esm[\\/])?(.+?)\.m?js$/;

/** Only a package that publishes BOTH builds can be bundled twice; an ESM-only one (loom-ui's
 * renderer-lit) has a single `dist/` and is exempt. */
const defaultPublishesEsm = (pkg: string): boolean => existsSync(resolve(pkg, "dist", "esm"));

function findDualPackageCopies(
  moduleIds: readonly string[],
  publishesEsm: (pkg: string) => boolean = defaultPublishesEsm
): string[] {
  const problems: string[] = [];
  const seen = new Map<string, string>();
  for (const id of moduleIds) {
    const m = LOOM_MODULE.exec(id.split("?")[0]);
    if (!m) continue;
    const [, pkg, esm, rel] = m;
    if (!publishesEsm(pkg)) continue;
    if (!esm) problems.push(`CommonJS build bundled: ${id}`);
    const key = `${pkg}::${rel.replace(/\\/g, "/")}`;
    const prior = seen.get(key);
    if (prior !== undefined) problems.push(`two copies of ${key}: ${prior} and ${id}`);
    else seen.set(key, id);
  }
  return problems;
}

const moduleIdsOf = async (config: InlineConfig): Promise<string[]> => {
  const result = (await build({
    ...config,
    logLevel: "silent",
    build: { ...config.build, write: false, minify: false },
  })) as Rollup.RollupOutput | Rollup.RollupOutput[];
  const outputs = (Array.isArray(result) ? result : [result]).flatMap((r) => r.output);
  const ids = new Set<string>();
  for (const o of outputs)
    if (o.type === "chunk") for (const id of Object.keys(o.modules)) ids.add(id);
  return [...ids];
};

describe("the helper itself (it must be able to fail)", () => {
  const esm = "/w/loom-ui/packages/core/dist/esm/browser.js";
  const cjs = "/w/loom-ui/packages/core/dist/browser.js";
  it("accepts a pure-ESM graph", () => {
    expect(
      findDualPackageCopies(
        [esm, "/w/loom/packages/core/dist/esm/index.js", "/w/app/x.ts"],
        () => true
      )
    ).toEqual([]);
  });
  it("flags a CommonJS module", () => {
    expect(findDualPackageCopies([cjs], () => true)).toEqual([`CommonJS build bundled: ${cjs}`]);
  });
  it("exempts a package that publishes no ESM build", () => {
    expect(
      findDualPackageCopies(["/w/loom-ui/packages/renderer-lit/dist/a.js"], () => false)
    ).toEqual([]);
  });
  it("flags the same source present as CJS and ESM", () => {
    expect(
      findDualPackageCopies([esm, cjs], () => true).some((p) => p.startsWith("two copies of"))
    ).toBe(true);
  });
});

describe("one copy of every loom / loom-ui package per bundle", () => {
  const targets: [string, InlineConfig][] = [
    ["web SPA", { root: webRoot, configFile: resolve(webRoot, "vite.config.ts") }],
    [
      "embed (genui-page.js)",
      { root: webRoot, configFile: resolve(webRoot, "vite.embed.config.ts") },
    ],
    ["authoring", { root: authoringRoot, configFile: resolve(authoringRoot, "vite.config.ts") }],
  ];
  const LOOM_PRESENT: Record<string, string[]> = {
    "web SPA": ["blueprint-runtime", "projection-runtime"],
    "embed (genui-page.js)": ["blueprint-runtime", "projection-runtime"],
  };
  for (const [name, config] of targets) {
    it(`${name}: only ESM builds, none duplicated`, async () => {
      const ids = await moduleIdsOf(config);
      // Not vacuous: the graph really contains both packages whose duplication matters.
      expect(
        ids.some((i) => /loom-ui[\\/]packages[\\/]core[\\/]dist[\\/]esm[\\/]/.test(i)),
        "@loomwork/ui-core is not in the graph"
      ).toBe(true);
      // The loom side too, where the target reaches it (a missing dist/esm must not exempt it silently).
      for (const pkg of LOOM_PRESENT[name] ?? [])
        expect(
          ids.some((i) =>
            new RegExp(`loom[\\\\/]packages[\\\\/]${pkg}[\\\\/]dist[\\\\/]esm[\\\\/]`).test(i)
          ),
          `@loomwork/${pkg} is not in the graph as ESM`
        ).toBe(true);
      expect(findDualPackageCopies(ids)).toEqual([]);
    }, 120_000);
  }
});

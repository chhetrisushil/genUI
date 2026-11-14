import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// The root barrel is imported by the browser bundle (apps/web). A VALUE import of the
// `@loomwork/ui-core` main entry anywhere in its graph reaches `node:crypto` (via core's dist/alias.js),
// which vite externalizes with a warning and which breaks at runtime if the code runs. The
// Experience governance family needs such imports, so it lives behind the server-only subpath
// `@genui/shared/governance`; this test keeps it, and anything like it, out of the barrel.

const IMPORT_RE = /^\s*(import|export)\s+([^;]*?)\s+from\s+["']([^"']+)["']/gm;

/** A specifier list is type-only when the whole statement is `import type` or every name is `type X`. */
const isTypeOnly = (kind: string, clause: string): boolean => {
  if (/^type\s/.test(clause)) return true;
  const named = /^\{([^}]*)\}$/.exec(clause.trim());
  if (kind === "import" && named) {
    const names = (named[1] ?? "")
      .split(",")
      .map((n) => n.trim())
      .filter(Boolean);
    return names.length > 0 && names.every((n) => n.startsWith("type "));
  }
  return false;
};

/** Every value import of `pkg` (exact specifier) in `source`. */
function valueImportsOf(source: string, pkg: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(IMPORT_RE)) {
    if (m[3] === pkg && !isTypeOnly(m[1] ?? "", m[2] ?? "")) out.push((m[0] ?? "").trim());
  }
  return out;
}

/** Offending value imports across every local module reachable from `entry`. */
function offenders(entry: string, pkg: string): string[] {
  const seen = new Set<string>();
  const found: string[] = [];
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const hit of valueImportsOf(source, pkg)) found.push(`${file}: ${hit}`);
    for (const m of source.matchAll(IMPORT_RE)) {
      const spec = m[3] ?? "";
      if (!spec.startsWith(".")) continue;
      const ts = resolve(dirname(file), spec.replace(/\.js$/, ".ts"));
      if (existsSync(ts)) visit(ts);
    }
  };
  visit(entry);
  return found;
}

describe("the @genui/shared root barrel stays browser-safe", () => {
  it("has no value import of the @loomwork/ui-core main entry in its graph", () => {
    expect(offenders(resolve(__dirname, "index.ts"), "@loomwork/ui-core")).toEqual([]);
  });

  it("the scanner fires: a value import is found, a type-only one is not", () => {
    expect(
      valueImportsOf('import { walk } from "@loomwork/ui-core";', "@loomwork/ui-core")
    ).toHaveLength(1);
    expect(
      valueImportsOf(
        'import { type Experience, walk } from "@loomwork/ui-core";',
        "@loomwork/ui-core"
      )
    ).toHaveLength(1);
    expect(
      valueImportsOf('import type { Experience } from "@loomwork/ui-core";', "@loomwork/ui-core")
    ).toEqual([]);
    expect(
      valueImportsOf('import { type Experience } from "@loomwork/ui-core";', "@loomwork/ui-core")
    ).toEqual([]);
    expect(
      valueImportsOf('import { walk } from "@loomwork/ui-core/browser";', "@loomwork/ui-core")
    ).toEqual([]);
  });

  it("the server-only entry is the one place that reaches the value imports", () => {
    expect(
      offenders(resolve(__dirname, "governance-entry.ts"), "@loomwork/ui-core").length
    ).toBeGreaterThan(0);
  });
});

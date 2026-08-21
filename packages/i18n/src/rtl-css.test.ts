import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

// ── The regression guard for direction-agnostic CSS ─────────────────────────
//
// Lives here rather than beside the CSS it checks, because @genui/widgets-lit is
// a browser package with no test runner — a guard that does not run is worse
// than none, since it reads as coverage.
//
// Converting the CSS once is easy; keeping it converted is the hard part, and a
// single `margin-left` added months from now breaks Arabic silently — nobody
// reviewing an English screenshot would see it. So the rule is enforced rather
// than documented.

const ROOTS = ["packages/widgets-lit/src", "apps/web/src", "apps/authoring/src"];

/** Physical properties with a logical equivalent that should have been used. */
const FORBIDDEN =
  /\b(?:margin|padding|border)-(?:left|right)\b|text-align:\s*(?:left|right)\b|^\s*(?:left|right):\s/;

function sourceFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(full);
    }
  };
  walk(root);
  return out;
}

function repoRoot(): string {
  let dir = process.cwd();
  for (;;) {
    if (fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return process.cwd();
    dir = parent;
  }
}

describe("the CSS stays direction-agnostic", () => {
  it("uses logical properties everywhere a physical one would break RTL", () => {
    const root = repoRoot();
    const offences: string[] = [];
    for (const dir of ROOTS) {
      const full = path.join(root, dir);
      if (!fs.existsSync(full)) continue;
      for (const file of sourceFiles(full)) {
        const lines = fs.readFileSync(file, "utf8").split("\n");
        lines.forEach((line, i) => {
          if (!FORBIDDEN.test(line)) return;
          // `left: 50%` with a symmetric translate is centring, not an edge
          // anchor, and is the same in both directions.
          if (/left:\s*50%/.test(line)) return;
          offences.push(`${path.relative(root, file)}:${i + 1}  ${line.trim()}`);
        });
      }
    }
    expect(offences).toEqual([]);
  });
});

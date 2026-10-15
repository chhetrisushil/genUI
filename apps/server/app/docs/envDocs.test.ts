import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

// ── Fitness guard: every environment variable the code reads is documented. ────────────────────
// `docs/configuration.md` is the complete env reference. This test fails when
//   (a) code reads an env var that is neither a row of that file nor in TEST_ONLY_ALLOWLIST,
//   (b) a variable documented there is not mentioned by any code (a stale row), or
//   (c) a file cited in the doc no longer exists or no longer mentions any of the row's variables.
// Citations are file-only on purpose: line numbers rot on every unrelated edit.
// The read detector is deliberately syntactic: `process.env.X`, `process.env["X"]`, `env("X")`,
// `env.X`, `${X:-…}` in shell scripts, and a quoted `"X"` literal with a known prefix (how the
// harness names a variable it passes around in a const or a list). Write the negative case first:
// `scanEnvReads` on a planted read must be reported as undocumented.

const REPO = path.resolve(__dirname, "../../../..");
const DOC = path.join(REPO, "docs/configuration.md");

/**
 * Variables that code may read WITHOUT a row in docs/configuration.md. Explicit and short on
 * purpose: adding to this list is a decision to leave a variable undocumented. Everything the
 * test harness reads is documented in the "Test, e2e and CI only" table instead.
 */
const TEST_ONLY_ALLOWLIST: readonly string[] = [
  "CI", // set by CI providers; read by nothing but tooling defaults
  "PATH",
  "NODE_OPTIONS",
  "TMPDIR",
];

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "coverage",
  ".git",
  ".turbo",
  "test-results",
  ".loom",
  "playwright-report",
]);
const SOURCE = /\.(ts|tsx|mts|cts|mjs|cjs|js|sh)$/;
// This file and its sibling carry planted fixtures; they are the guard, not subjects of it.
const SELF = /apps\/server\/app\/docs\/(envDocs|docLinks)\.test\.ts$/;
const NAME = "[A-Z][A-Z0-9_]{2,}";
const PREFIXED =
  "(?:GENUI|E2E|PROBE|SLACK|GEMINI|GOOGLE|TEST_DATABASE_URL|DATABASE_URL|PG)_[A-Z0-9_]+";

/** Names of environment variables read by `text`, as `name -> first 1-based line`. */
function scanEnvReads(text: string, isShell = false): Map<string, number> {
  const out = new Map<string, number>();
  const note = (name: string, offset: number): void => {
    if (!out.has(name)) out.set(name, text.slice(0, offset).split("\n").length);
  };
  const patterns: RegExp[] = isShell
    ? [new RegExp(`\\$\\{(${NAME})[:}\\-=+]`, "g"), /\$(HOME)\b/g]
    : [
        new RegExp(`process\\.env\\.(${NAME})\\b`, "g"),
        new RegExp(`process\\.env\\[\\s*["'\`](${NAME})["'\`]\\s*\\]`, "g"),
        new RegExp(`\\benv\\(\\s*["'\`](${NAME})["'\`]`, "g"),
        // `env.X` on a parameter named env (resolveAuthSecret(env), envLocales(env), testDbGuard).
        new RegExp(`(?<![\\w.])env\\.(${NAME})\\b`, "g"),
        new RegExp(`import\\.meta\\.env\\.(${NAME})\\b`, "g"),
        // A quoted literal with a known prefix: a name held in a const or listed for a loop.
        new RegExp(`["'\`](${PREFIXED})["'\`]`, "g"),
      ];
  for (const re of patterns) for (const m of text.matchAll(re)) note(m[1] as string, m.index ?? 0);
  return out;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (SOURCE.test(entry.name) && !SELF.test(full.split(path.sep).join("/"))) out.push(full);
  }
  return out;
}

interface DocRow {
  names: string[];
  refs: Array<{ file: string }>;
}

/** Table rows of the doc: every backticked UPPER_CASE name in the first cell + file refs. */
function parseDoc(markdown: string): DocRow[] {
  const rows: DocRow[] = [];
  for (const line of markdown.split("\n")) {
    if (!line.startsWith("| `")) continue;
    const cells = line.split("|").map((c) => c.trim());
    const names = [...(cells[1] ?? "").matchAll(new RegExp(`\`(${NAME})\``, "g"))].map(
      (m) => m[1] as string
    );
    if (names.length === 0) continue;
    const refs = [...line.matchAll(/`([\w./-]+\.(?:ts|tsx|mjs|cjs|cts|sh))`/g)].map((m) => ({
      file: m[1] as string,
    }));
    rows.push({ names, refs });
  }
  return rows;
}

/** Env reads that neither the doc nor the allowlist covers. */
function undocumented(
  reads: Iterable<string>,
  documented: ReadonlySet<string>,
  allow: readonly string[] = TEST_ONLY_ALLOWLIST
): string[] {
  return [...reads].filter((n) => !documented.has(n) && !allow.includes(n)).sort();
}

/** Citations whose file is missing, or mentions none of the row's variables anywhere. */
function badCitations(rs: DocRow[], repo = REPO): string[] {
  const bad: string[] = [];
  for (const row of rs) {
    for (const ref of row.refs) {
      const abs = path.join(repo, ref.file);
      if (!fs.existsSync(abs)) {
        bad.push(`${ref.file}: file does not exist`);
        continue;
      }
      const text = fs.readFileSync(abs, "utf8");
      const ok = row.names.some(
        (n) => text.includes(n) || (n === "HOME" && text.includes("$HOME"))
      );
      if (!ok) bad.push(`${ref.file} does not mention ${row.names.join("/")}`);
    }
  }
  return bad;
}

const doc = fs.readFileSync(DOC, "utf8");
const rows = parseDoc(doc);
const documented = new Set(rows.flatMap((r) => r.names));
const files = walk(REPO);
const reads = new Map<string, string[]>();
const mentioned = new Set<string>();
for (const f of files) {
  const text = fs.readFileSync(f, "utf8");
  for (const name of scanEnvReads(text, f.endsWith(".sh")).keys())
    reads.set(name, [...(reads.get(name) ?? []), path.relative(REPO, f)]);
  for (const name of documented) if (text.includes(name)) mentioned.add(name);
}

describe("docs/configuration.md covers every env var the code reads", () => {
  it("finds a plausible number of reads (the scanner is live)", () => {
    expect(reads.size).toBeGreaterThan(40);
    expect(reads.has("GENUI_AUTH_SECRET")).toBe(true);
    expect(reads.has("DATABASE_URL_LOOM")).toBe(true);
    expect(reads.has("PGSUPERPASS")).toBe(true);
  });

  it("documents every variable the code reads", () => {
    const missing = undocumented(reads.keys(), documented).map(
      (n) => `${n} (read in ${(reads.get(n) ?? []).slice(0, 3).join(", ")})`
    );
    expect(
      missing,
      "add a row to docs/configuration.md (and .env.example), or add the name to TEST_ONLY_ALLOWLIST"
    ).toEqual([]);
  });

  it("has no documented variable that no code mentions", () => {
    expect([...documented].filter((n) => !mentioned.has(n)).sort()).toEqual([]);
  });

  it("every cited file exists and still mentions one of the row's variables", () => {
    expect(badCitations(rows)).toEqual([]);
  });
});

describe("negative cases: the guard fires", () => {
  it("flags a planted process.env read that is not documented", () => {
    const planted = scanEnvReads("const x = process.env.GENUI_FAKE_PLANTED_VAR ?? 'a';");
    expect([...planted.keys()]).toEqual(["GENUI_FAKE_PLANTED_VAR"]);
    expect(undocumented(planted.keys(), documented)).toEqual(["GENUI_FAKE_PLANTED_VAR"]);
  });

  it("flags every read shape", () => {
    const shapes = [
      "process.env['GENUI_FAKE_A']",
      "env('GENUI_FAKE_B', '1')",
      "const ok = env.GENUI_FAKE_C === '1'",
      'const NAME = "GENUI_FAKE_D"',
    ].join("\n");
    expect(undocumented(scanEnvReads(shapes).keys(), documented)).toEqual([
      "GENUI_FAKE_A",
      "GENUI_FAKE_B",
      "GENUI_FAKE_C",
      "GENUI_FAKE_D",
    ]);
    expect(undocumented(scanEnvReads('X="${GENUI_FAKE_E:-1}"', true).keys(), documented)).toEqual([
      "GENUI_FAKE_E",
    ]);
  });

  it("does not mistake constants or object keys for reads", () => {
    const code =
      'export const GENUI_CATALOG_ID = "genui.widgets.v1";\nconst o = { GENUI_X_KEY: 1 };';
    expect([...scanEnvReads(code).keys()]).toEqual([]);
  });

  it("honours the allowlist and a documented name", () => {
    expect(undocumented(["GENUI_AUTH_SECRET", "CI"], documented)).toEqual([]);
    expect(undocumented(["GENUI_FAKE_F"], documented, ["GENUI_FAKE_F"])).toEqual([]);
  });

  it("parseDoc reads file-only citations (a :line suffix is no longer a citation)", () => {
    const row = parseDoc("| `GENUI_FAKE_G` | - | no | no | x | `apps/server/app/wiring.ts` |");
    expect(row).toEqual([
      { names: ["GENUI_FAKE_G"], refs: [{ file: "apps/server/app/wiring.ts" }] },
    ]);
    expect(parseDoc("| `GENUI_FAKE_G` | x | `apps/server/app/wiring.ts:1` |")[0]?.refs).toEqual([]);
  });

  it("a citation to a missing file, or a file that never mentions the variable, is caught", () => {
    const row = (file: string): DocRow[] => [{ names: ["GENUI_FAKE_H"], refs: [{ file }] }];
    expect(badCitations(row("apps/server/app/no-such-file.ts"))).toEqual([
      "apps/server/app/no-such-file.ts: file does not exist",
    ]);
    expect(badCitations(row("package.json"))).toEqual([
      "package.json does not mention GENUI_FAKE_H",
    ]);
  });
});

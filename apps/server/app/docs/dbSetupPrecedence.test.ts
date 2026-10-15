import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// scripts/db-setup.sh re-seeds domain tables, so WHICH server it targets must be unambiguous:
// command line > .env > default. `--print-target` resolves and prints the target, then exits
// before any connection, so this runs without a database. The script is copied into a scratch
// "repo" (it cd's to its own parent) with a scratch .env; the real .env is never read.

const SCRIPT = path.resolve(__dirname, "../../../../scripts/db-setup.sh");
const tmpRoots: string[] = [];

function target(envFile: string | null, cli: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dbsetup-"));
  tmpRoots.push(root);
  fs.mkdirSync(path.join(root, "scripts"));
  fs.copyFileSync(SCRIPT, path.join(root, "scripts/db-setup.sh"));
  if (envFile !== null) fs.writeFileSync(path.join(root, ".env"), envFile);
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: root, ...cli };
  const r = spawnSync("bash", [path.join(root, "scripts/db-setup.sh"), "--print-target"], {
    env,
    encoding: "utf8",
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}

afterAll(() => {
  for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true });
});

describe("scripts/db-setup.sh target precedence: command line > .env > default", () => {
  it("default when neither is set", () => {
    const out = target(null, {});
    expect(out).toContain("localhost:5432 as 'postgres'");
    expect(out).toContain("PGPORT from default");
  });

  it(".env beats the default", () => {
    const out = target("PGPORT=5433\nPGHOST=db.env.example\n", {});
    expect(out).toContain("db.env.example:5433");
    expect(out).toContain("PGPORT from .env");
    expect(out).toContain("PGHOST from .env");
  });

  it("the command line beats .env (even when it equals the default)", () => {
    const out = target("PGPORT=5433\nPGHOST=db.env.example\n", {
      PGPORT: "5432",
      PGHOST: "cli.host",
    });
    expect(out).toContain("cli.host:5432");
    expect(out).toContain("PGPORT from command line");
    expect(out).toContain("PGHOST from command line");
    expect(out.split("\n")[0]).not.toContain("5433");
  });

  it("is per variable: CLI port with .env host", () => {
    const out = target("PGPORT=5433\nPGHOST=db.env.example\n", { PGPORT: "6000" });
    expect(out).toContain("db.env.example:6000");
    expect(out).toContain("PGHOST from .env");
  });

  it("never prints the superuser password", () => {
    const out = target("PGSUPERPASS=sekrit-value\n", {});
    expect(out).not.toContain("sekrit-value");
    expect(out).toContain("PGSUPERPASS from .env");
  });
});

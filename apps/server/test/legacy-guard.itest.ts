import { execFileSync, spawn } from "node:child_process";
import * as net from "node:net";
import * as path from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  LegacyDatabaseRefused,
  assertNoLegacyObjects,
  readLegacyObjects,
} from "../app/store/legacyGuard";
import { TEST_DOMAIN_URL, bootstrapLoomDb, dropLegacyObjectsForTest } from "./db";

// The pre-6.3 boot guard against Postgres, and at PROCESS level: the real `app/main.ts` exits 1 with
// the fix when the database still holds a legacy object, before it migrates, sweeps or listens. It runs
// on a SCRATCH database (test/scratchDb.cjs) so the shared one is never given a legacy object. A
// guard that refused a healthy database would fail every other itest file, which boot the real
// server against the shared database - that is the "starts clean" half.

const SERVER_DIR = path.resolve(__dirname, "..");
const SCRATCH = path.join(__dirname, "scratchDb.cjs");
const TSX = path.join(SERVER_DIR, "node_modules/.bin/tsx");

let scratch: { name: string; url: string };
let pool: Pool;

beforeAll(async () => {
  scratch = JSON.parse(
    execFileSync("node", [SCRATCH, "create", "legacyguard", String(process.pid)], {
      encoding: "utf8",
    })
  );
  pool = new Pool({ connectionString: scratch.url, max: 2 });
  await bootstrapLoomDb(pool);
}, 120_000);
afterAll(async () => {
  await pool?.end();
  if (scratch !== undefined) execFileSync("node", [SCRATCH, "drop", scratch.name]);
});

const ORPHAN = "sha256:orphan-legacy-guard";
const ORPHAN_BLOB = "sha256:orphan-blob-legacy-guard";
/** A port nothing is listening on right now (bound to 0, read, released). */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });

const portInUse = (port: number) =>
  new Promise<boolean>((resolve) => {
    const sock = net.connect({ port, host: "127.0.0.1" });
    sock.once("connect", () => {
      sock.destroy();
      resolve(true);
    });
    sock.once("error", () => resolve(false));
  });

/** Whether any process of the group is still alive (signal 0 probes without sending). */
const groupAlive = (pgid: number): boolean => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Every process group this file spawned, so afterAll can reap a leftover even if a test failed early. */
const spawned = new Set<number>();
afterAll(() => {
  for (const pgid of spawned) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // already gone
    }
  }
});

/**
 * Boot the real server as its OWN process group (`detached`) on free ports, wait for it to exit (or kill
 * it at the timeout), and ALWAYS kill the whole group: `tsx` forks the node that runs main.ts, so killing
 * only the direct child would leave that grandchild (and its listening ports) orphaned.
 */
const boot = async () => {
  const [httpPort, mcpPort] = await Promise.all([freePort(), freePort()]);
  const child = spawn(TSX, ["app/main.ts"], {
    cwd: SERVER_DIR,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      DATABASE_URL_LOOM: scratch.url,
      DATABASE_URL_DOMAIN: TEST_DOMAIN_URL,
      GENUI_LLM_OFFLINE: "1",
      // Ports the guard must never reach: if it did, these would be bound.
      GENUI_HTTP_PORT: String(httpPort),
      GENUI_MCP_PORT: String(mcpPort),
      GENUI_MCP_APPS_PORT: "0",
    },
  });
  const pgid = child.pid as number;
  spawned.add(pgid);
  let out = "";
  child.stdout?.on("data", (d) => {
    out += d;
  });
  child.stderr?.on("data", (d) => {
    out += d;
  });
  try {
    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), 90_000); // timing-bound: a cold tsx start plus the guard query
      child.once("exit", (c) => {
        clearTimeout(timer);
        resolve(c);
      });
    });
    return { code, out, httpPort, mcpPort };
  } finally {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // the whole group already exited
    }
    // SIGKILL is delivered at once, but the kernel reaps the group a moment later.
    const until = Date.now() + 10_000;
    while (groupAlive(pgid) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
    expect(groupAlive(pgid)).toBe(false); // no child (tsx, or the node it forked) survives
    spawned.delete(pgid);
  }
};

describe("the pre-6.3 boot guard", () => {
  it("a fresh baseline holds no legacy object and passes", async () => {
    expect(await readLegacyObjects(pool)).toEqual([]);
    await expect(assertNoLegacyObjects(pool)).resolves.toBeUndefined();
  });

  it("sees the old table, and each old checkpoint column", async () => {
    await pool.query("CREATE TABLE app.blueprint_versions (version_hash text PRIMARY KEY)");
    expect(await readLegacyObjects(pool)).toEqual(["app.blueprint_versions"]);
    await pool.query("DROP TABLE app.blueprint_versions");
    await pool.query(
      "ALTER TABLE app.checkpoints ADD COLUMN public_layout jsonb, ADD COLUMN private_manifest jsonb"
    );
    expect(await readLegacyObjects(pool)).toEqual([
      "app.checkpoints.private_manifest",
      "app.checkpoints.public_layout",
    ]);
    await expect(assertNoLegacyObjects(pool)).rejects.toBeInstanceOf(LegacyDatabaseRefused);
    await pool.query(
      "ALTER TABLE app.checkpoints DROP COLUMN public_layout, DROP COLUMN private_manifest"
    );
    expect(await readLegacyObjects(pool)).toEqual([]);
  });

  it("the real server exits 1 with the fix, before listening and before the retention sweep", async () => {
    await pool.query("CREATE TABLE app.blueprint_versions (version_hash text PRIMARY KEY)");
    // The sweep deletes blobs: a refused start must not have run it.
    await pool.query(
      "INSERT INTO app.content_blobs (address, bytes, size) VALUES ($1, '\\x00', 1)",
      [ORPHAN_BLOB]
    );
    await pool.query(
      `INSERT INTO app.experience_versions (version_hash, dashboard_id, content_ref, created_at, refs_recorded_at)
       VALUES ($1, 'dash_gone_guard', $2, now() - interval '2 hours', now())`,
      [ORPHAN, ORPHAN_BLOB]
    );
    try {
      const result = await boot();
      expect(result.code).toBe(1);
      // nothing was ever bound on the ports it was given
      for (const port of [result.httpPort, result.mcpPort])
        expect(await portInUse(port)).toBe(false);
      expect(result.out).toContain("REFUSING TO START");
      expect(result.out).toContain(
        "this server cannot open a pre-6.3 database; restore it with a 6.3-era release and run the drop first"
      );
      expect(result.out).toContain("app.blueprint_versions");
      expect(result.out).not.toMatch(/HTTP server|listening on|API \+ web on/i);
      const blob = await pool.query("SELECT 1 FROM app.content_blobs WHERE address = $1", [
        ORPHAN_BLOB,
      ]);
      expect(blob.rowCount).toBe(1);
    } finally {
      await pool.query("DROP TABLE app.blueprint_versions");
    }
  }, 120_000);

  it("the TEST reset normalises a database an older branch polluted: legacy objects gone, CHECKs back", async () => {
    // What an older branch's test infra does: recreate the legacy objects and remove the CHECKs.
    await pool.query("CREATE TABLE app.blueprint_versions (version_hash text PRIMARY KEY)");
    await pool.query(
      "ALTER TABLE app.checkpoints ADD COLUMN public_layout jsonb, ADD COLUMN private_manifest jsonb"
    );
    const { rows: checks } = await pool.query<{ conname: string; t: string }>(
      "SELECT conname, conrelid::regclass::text AS t FROM pg_constraint WHERE conname LIKE 'chk\\_%\\_new\\_hash'"
    );
    expect(checks.length).toBeGreaterThan(0);
    for (const c of checks) await pool.query(`ALTER TABLE ${c.t} DROP CONSTRAINT ${c.conname}`);
    expect(await readLegacyObjects(pool)).toHaveLength(3);

    await bootstrapLoomDb(pool); // the step every itest runs first

    expect(await readLegacyObjects(pool)).toEqual([]);
    const after = await pool.query(
      "SELECT conname FROM pg_constraint WHERE conname LIKE 'chk\\_%\\_new\\_hash'"
    );
    expect(after.rowCount).toBe(checks.length);
    await dropLegacyObjectsForTest(pool); // idempotent on a clean database
    expect(await readLegacyObjects(pool)).toEqual([]);
  }, 60_000);
});

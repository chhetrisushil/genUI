import { execFileSync } from "node:child_process";
import * as path from "node:path";

// The e2e run's OWN databases. A run used to share the developer's `genui_loom` / `genui_domain`: it
// migrated, seeded and (worse) emptied the log under a dev server running on them. Now every run
// creates a scratch pair (test/scratchDb.cjs — the same helper the boot-guard tests use), points the
// server at it, and drops it at the end.
//
// Why scratch rather than a fixed `genui_loom_e2e`: scratch works unchanged locally and in CI. CI's
// `genui` role is a superuser (the service is created with POSTGRES_USER=genui) and a local cluster
// falls back to the `postgres` superuser, which scratchDb.cjs already does; a fixed name would need
// creating up front in both places and would collide between two concurrent runs.
//
// Lifecycle. Playwright evaluates the config in the main process AND again in each worker, so the
// pair is created only when the env does not already carry one: the main process creates it and sets
// the env, workers inherit it. Cleanup is layered: globalTeardown (normal end, failure, SIGINT), a
// synchronous `exit` hook in the creating process (a teardown that never ran), and the prefix sweep
// at the next creation (a SIGKILL'd run: drops every e2e scratch whose pid is dead).

const HELPER = path.resolve(__dirname, "../../apps/server/test/scratchDb.cjs");
const LOOM_TAG = "e2el";
const DOMAIN_TAG = "e2ed";
const ENV_LOOM = "E2E_SCRATCH_LOOM_URL";
const ENV_DOMAIN = "E2E_SCRATCH_DOMAIN_URL";

const node = (...args: string[]): string =>
  execFileSync(process.execPath, [HELPER, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });

interface Scratch {
  name: string;
  url: string;
}

/** The scratch URLs for this run, creating the pair if this is the process that starts the run. */
export function e2eDatabases(): { loom: string; domain: string } {
  const existing = { loom: process.env[ENV_LOOM], domain: process.env[ENV_DOMAIN] };
  if (existing.loom !== undefined && existing.domain !== undefined)
    return { loom: existing.loom, domain: existing.domain };

  // The OWNER pid in each name is this process (Playwright's main process, alive for the whole run), NOT the
  // short-lived helper child: sweep() keeps a database whose owner is alive, so a concurrent run's sweep
  // cannot drop this run's databases.
  const owner = String(process.pid);
  for (const tag of [LOOM_TAG, DOMAIN_TAG]) node("sweep", tag);
  const loom = JSON.parse(node("create", LOOM_TAG, owner)) as Scratch;
  const domain = JSON.parse(node("create", DOMAIN_TAG, owner)) as Scratch;
  process.env[ENV_LOOM] = loom.url;
  process.env[ENV_DOMAIN] = domain.url;
  process.env.E2E_SCRATCH_NAMES = `${loom.name},${domain.name}`;
  process.env.E2E_SCRATCH_OWNER = String(process.pid);
  // A teardown that never ran (hard exit of the main process): drop synchronously on the way out.
  process.on("exit", () => dropE2eDatabases());
  return { loom: loom.url, domain: domain.url };
}

/** Drop this run's scratch pair. Idempotent; a no-op in any process that did not create it. */
export function dropE2eDatabases(): void {
  const names = process.env.E2E_SCRATCH_NAMES;
  if (names === undefined || process.env.E2E_SCRATCH_OWNER !== String(process.pid)) return;
  Reflect.deleteProperty(process.env, "E2E_SCRATCH_NAMES");
  for (const name of names.split(",")) {
    try {
      node("drop", name);
    } catch (err) {
      console.error(`[e2e] could not drop scratch database ${name}: ${String(err)}`);
    }
  }
}

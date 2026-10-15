import { execFileSync } from "node:child_process";
import * as path from "node:path";

// The integration run's OWN databases (vitest.integration.config.ts `globalSetup`). The suite used to
// run against the developer's `genui_loom` / `genui_domain`: `resetAppTables` truncated every app table
// between suites and `seedDomainDb` dropped and recreated the domain tables, so each run WIPED the dev
// dashboards. Now every run creates a scratch pair with test/scratchDb.cjs (the helper e2e and the
// boot-guard tests use), points every URL the harness and the app read at it, and drops it at the end.
//
//   genui_intl_<pid>_<rand>   loom event log + app schema   (e2e's pair is genui_e2el_* / genui_e2ed_*)
//   genui_intd_<pid>_<rand>   the seeded domain data
//
// Lifecycle: created here, before any worker starts (workers inherit process.env); dropped by the
// returned teardown (normal end, failure, Ctrl-C), by a synchronous `exit` hook (a teardown that never
// ran), and swept by dead pid at the next run's start (a SIGKILL'd run). If a pair cannot be created the
// run FAILS: it never falls through to the URLs in the ambient environment.
//
// CI works unchanged: its `genui` role is a superuser, and CI's TEST_DATABASE_URL_* only supply the
// server to create the pair on.

const HELPER = path.resolve(__dirname, "scratchDb.cjs");
const LOOM_TAG = "intl";
const DOMAIN_TAG = "intd";

const helper = (...args: string[]): string =>
  execFileSync(process.execPath, [HELPER, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });

interface Scratch {
  name: string;
  url: string;
}

/** The helper's verbs, injectable so the lifecycle is unit-testable without a database. */
export type ScratchHelper = (...args: string[]) => string;

/**
 * Create the run's pair, point all four env vars at it, and return the idempotent dropper. `owner` is the
 * pid recorded in the names (see below); `onExit` registers the synchronous last-resort cleanup.
 */
export function createScratchPair(
  run: ScratchHelper,
  env: Record<string, string | undefined>,
  owner: string,
  onExit: (fn: () => void) => void = () => {}
): () => void {
  for (const tag of [LOOM_TAG, DOMAIN_TAG]) run("sweep", tag);
  const loom = JSON.parse(run("create", LOOM_TAG, owner)) as Scratch;
  let domain: Scratch;
  try {
    domain = JSON.parse(run("create", DOMAIN_TAG, owner)) as Scratch;
  } catch (err) {
    run("drop", loom.name);
    throw err;
  }
  // Every spelling the harness (test/db.ts) and the app (app/store/db.ts) read.
  env.TEST_DATABASE_URL_LOOM = loom.url;
  env.DATABASE_URL_LOOM = loom.url;
  env.TEST_DATABASE_URL_DOMAIN = domain.url;
  env.DATABASE_URL_DOMAIN = domain.url;

  let dropped = false;
  const dropAll = (): void => {
    if (dropped) return;
    dropped = true;
    for (const name of [loom.name, domain.name]) {
      try {
        run("drop", name);
      } catch (err) {
        console.error(`[integration] could not drop scratch database ${name}: ${String(err)}`);
      }
    }
  };
  onExit(dropAll);
  return dropAll;
}

export default function setup(): () => void {
  // Owner = vitest's MAIN process (this one: globalSetup runs in it and it outlives every worker), not the
  // short-lived helper child, so a concurrent run's sweep sees this run as alive and keeps its databases.
  return createScratchPair(helper, process.env, String(process.pid), (fn) =>
    process.on("exit", fn)
  );
}

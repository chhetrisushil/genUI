// The hard guard in front of `dropLegacyObjectsForTest`. That function DROPs a table and two columns, and
// its target URL falls back (TEST_DATABASE_URL_LOOM -> DATABASE_URL_LOOM -> the dev default), so a test or
// e2e run pointed at a real database would silently destroy data. It runs only when BOTH hold:
//   (a) a test context: vitest sets VITEST; the e2e server entry sets GENUI_E2E=1;
//   (b) the target is an explicitly allowed test database:
//       - the URL IS `TEST_DATABASE_URL_LOOM` (same host, port, database and user), or
//       - the local dev default `genui_loom` on 127.0.0.1/localhost:5433, or
//       - a scratch database made by test/scratchDb.cjs (`genui_<tag>_<pid>_<rand>`) on a local host, or
//         on the host and port of `TEST_DATABASE_URL_LOOM` (where those scratch databases are made).
// Anything else throws. A message names the database only: never the URL (it carries credentials).

export interface TestDbTarget {
  /** The server's own answer to `SELECT current_database()`. */
  database: string;
  /** Host and port the pool dials (from its connection string or options). */
  host: string;
  port: number;
  user?: string;
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const DEV_DEFAULT_DB = "genui_loom";
const DEV_DEFAULT_PORT = 5433;
/** The names `scratchDb.cjs create <tag>` mints: `genui_<tag>_<pid>_<6 base-36 chars>`. */
export const SCRATCH_NAME = /^genui_[a-z0-9]+_\d+_[a-z0-9]{6}$/;

/** What a connection string dials; undefined when it is not a parseable URL. */
export function targetFromUrl(url: string): Omit<TestDbTarget, "database"> & { database: string } {
  const u = new URL(url);
  // libpq / pg-connection-string honour connection parameters in the query string, and `?host=`
  // (or hostaddr / port / dbname / user) would dial somewhere other than the authority checked here.
  const redirect = ["host", "hostaddr", "port", "dbname", "user", "service"].filter((k) =>
    u.searchParams.has(k)
  );
  if (redirect.length > 0)
    throw new Error(
      `refusing to normalise the database: its connection string sets ${redirect.join(", ")} as a query parameter, which can redirect the connection`
    );
  return {
    database: decodeURIComponent(u.pathname.replace(/^\//, "")),
    host: u.hostname,
    port: u.port === "" ? 5432 : Number(u.port),
    user: decodeURIComponent(u.username),
  };
}

function sameServer(a: TestDbTarget, b: TestDbTarget): boolean {
  return a.host === b.host && a.port === b.port;
}

/** Throws unless this is a test context AND an allowed test database. */
export function assertTestDbTarget(
  target: TestDbTarget,
  env: Record<string, string | undefined> = process.env
): void {
  const inTestContext = (env.VITEST !== undefined && env.VITEST !== "") || env.GENUI_E2E === "1";
  if (!inTestContext)
    throw new Error(
      "refusing to normalise the database: not a test context (neither VITEST nor GENUI_E2E=1 is set). dropLegacyObjectsForTest is for the test database only."
    );

  const explicit = env.TEST_DATABASE_URL_LOOM;
  let explicitTarget: ReturnType<typeof targetFromUrl> | undefined;
  if (explicit !== undefined && explicit !== "") {
    try {
      explicitTarget = targetFromUrl(explicit);
    } catch {
      explicitTarget = undefined; // unparseable: it cannot allow anything
    }
  }
  const local = LOCAL_HOSTS.has(target.host);
  const isExplicit =
    explicitTarget !== undefined &&
    sameServer(target, explicitTarget) &&
    target.database === explicitTarget.database &&
    (target.user === undefined ||
      explicitTarget.user === undefined ||
      target.user === explicitTarget.user);
  const isDevDefault =
    local && target.port === DEV_DEFAULT_PORT && target.database === DEV_DEFAULT_DB;
  const isScratch =
    SCRATCH_NAME.test(target.database) &&
    (local || (explicitTarget !== undefined && sameServer(target, explicitTarget)));

  if (isExplicit || isDevDefault || isScratch) return;
  throw new Error(
    `refusing to normalise database "${target.database}": it is not an allowed test database (the TEST_DATABASE_URL_LOOM database, the local dev default "${DEV_DEFAULT_DB}" on 127.0.0.1/localhost:${DEV_DEFAULT_PORT}, or a scratch database). ${local ? "" : "The host is not local. "}Point the tests at a throwaway database.`
  );
}

/**
 * The e2e server's own guard, stricter than {@link assertTestDbTarget}: it may boot ONLY on a scratch
 * database (the run's own pair, e2e/lib/scratchDbs.ts), never on the shared test database or the
 * developer's `genui_loom` — which the general guard permits for the integration suite. An unset,
 * unparseable or non-scratch URL throws, naming the database only, never the URL.
 */
export function assertScratchOnly(urls: Record<string, string | undefined>): void {
  for (const [label, url] of Object.entries(urls)) {
    // Unset is a refusal too: the app would then fall back to its dev default.
    if (url === undefined || url === "")
      throw new Error(`e2e refuses to boot: ${label} is not set`);
    let db: string;
    try {
      db = targetFromUrl(url).database;
    } catch {
      throw new Error(`e2e refuses to boot: ${label} is not a parseable database URL`);
    }
    if (!SCRATCH_NAME.test(db))
      throw new Error(
        `e2e refuses to boot on ${label} database "${db}": e2e runs on its own scratch database, never a shared or dev one`
      );
  }
}

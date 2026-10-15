// The hard guard in front of every DESTRUCTIVE test helper (test/db.ts): `dropLegacyObjectsForTest`
// (DROP TABLE / DROP COLUMN), `bootstrapLoomDb`, `resetAppTables` (TRUNCATE ... CASCADE) and
// `seedDomainDb` (drops + recreates the domain tables). The target URL falls back
// (TEST_DATABASE_URL_LOOM -> DATABASE_URL_LOOM -> the dev default), so a test or e2e run pointed at a real
// database would silently destroy data: an integration run used to wipe the developer's dashboards.
// It runs only when BOTH hold:
//   (a) a test context: vitest sets VITEST; the e2e server entry sets GENUI_E2E=1;
//   (b) the target is a SCRATCH database made by test/scratchDb.cjs (`genui_<tag>_<pid>_<rand>`: the
//       integration run's `intl`/`intd`, e2e's `e2el`/`e2ed`, a test's own) on a local host, or on the
//       host and port of `TEST_DATABASE_URL_LOOM` (where those scratch databases are made).
// There is deliberately NO allowance for a named database: not the dev `genui_loom`/`genui_domain`, not a
// shared CI database. Every suite creates its own scratch pair, so nothing needs one.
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
      `refusing to touch the database: its connection string sets ${redirect.join(", ")} as a query parameter, which can redirect the connection`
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
      "refusing to touch the database: not a test context (neither VITEST nor GENUI_E2E=1 is set). The destructive test helpers are for scratch test databases only."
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
  const isScratch =
    SCRATCH_NAME.test(target.database) &&
    (local || (explicitTarget !== undefined && sameServer(target, explicitTarget)));

  if (isScratch) return;
  throw new Error(
    `refusing to touch database "${target.database}": only a scratch database (genui_<tag>_<pid>_<rand>, made by test/scratchDb.cjs) may be truncated, dropped from or re-seeded by a test. ${local ? "" : "The host is not local. "}Never the developer's genui_loom / genui_domain.`
  );
}

/**
 * The e2e server's own guard, stricter than {@link assertTestDbTarget}: it may boot ONLY on a scratch
 * database (the run's own pair, e2e/lib/scratchDbs.ts), never on the shared test database or the
 * developer's `genui_loom`. An unset,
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
        `e2e refuses to boot on ${label} database "${db}": this run uses its own scratch database, never a shared or dev one`
      );
  }
}

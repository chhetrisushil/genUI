// `pnpm loom:retention [-- --ttl 90d] [-- --apply]` - the operator's retention pass.
//
// DRY by default: it classifies every execution that has been idle past the TTL with loom's own
// `evaluate` (the same gates `--apply` consults) and prints what would be reclaimed, what is held by a
// pin, and how many superseded snapshots would be pruned. `--apply` deletes.
//
// Why this is not `loom retention run --policy`: that command builds its own LogLifecycle from the
// stores and cannot know this app's pins, so it would delete approval evidence. This script runs the
// pass over `app.lifecycle`, which carries them. See app/retention.ts.
//
// Run it with the production environment (DATABASE_URL_LOOM, DATABASE_URL_DOMAIN, ...), like
// loom:recover: it loads app/config.ts.

// Inspect the composition without starting its timer service against the database (loom's CLI does
// the same). Must be set before the config module is imported.
process.env.LOOM_NO_AUTOSTART = "1";

import { parseDuration, parseRetentionSettings } from "../app/retention";

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const apply = argv.includes("--apply");
  const ttlFlag = flag(argv, "--ttl");
  const env = { ...process.env };
  if (ttlFlag !== undefined) {
    parseDuration("--ttl", ttlFlag); // a usage error should name the flag, not the variable
    env.GENUI_RETENTION_TTL = ttlFlag;
  }
  const settings = parseRetentionSettings(env);
  if (settings === undefined) {
    console.error(
      "retention needs a TTL: set GENUI_RETENTION_TTL or pass --ttl <duration> (e.g. --ttl 90d). There is no default."
    );
    return 2;
  }
  const { app } = await import("../app/config");
  const { appRetentionPass } = await import("../app/retentionRun");
  const { describeSummary } = await import("../app/retention");
  const { closePools } = await import("../app/store/db");
  try {
    console.log(
      `retention ${apply ? "APPLY" : "DRY RUN (pass --apply to delete)"} - ttl ${settings.ttlMs}ms, keep ${settings.keepLatest} snapshot(s)`
    );
    const summary = await appRetentionPass(app.lifecycle, settings, {
      apply,
      log: (m) => console.error(m),
    })();
    console.log(describeSummary(summary));
    return summary.failed > 0 ? 1 : 0;
  } finally {
    await closePools();
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);

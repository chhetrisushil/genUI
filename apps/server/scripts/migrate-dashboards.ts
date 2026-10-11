import { runMigrationCli } from "../app/store/migrations/cli";

// Usage:
//   pnpm --filter @genui/server migrate:dashboards -- --dry-run [--database-url URL] [--report out.json]
//   pnpm --filter @genui/server migrate:dashboards -- --confirm-live [--database-url URL] [--report out.json]
//   pnpm --filter @genui/server migrate:dashboards -- --verify [--database-url URL] [--report out.json]
runMigrationCli(process.argv.slice(2), process.env).then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(1);
  }
);

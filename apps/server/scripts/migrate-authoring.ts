import { runAuthoringMigrationCli } from "../app/store/migrations/authoringCli";

// Usage:
//   pnpm --filter @genui/server migrate:authoring                                    dry run (the default): writes nothing
//   pnpm --filter @genui/server migrate:authoring -- --dry-run [--accept-param-loss] [--database-url URL] [--report out.json]
//   pnpm --filter @genui/server migrate:authoring -- --confirm-live [--accept-param-loss] [--database-url URL] [--report out.json]
//   pnpm --filter @genui/server migrate:authoring -- --verify [--database-url URL] [--report out.json]
runAuthoringMigrationCli(process.argv.slice(2), process.env).then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(1);
  }
);

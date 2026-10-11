import { runStatusCli } from "../app/store/migrations/statusCli";

// READ-ONLY: may the legacy world be dropped? Exit 0 only when readyToDrop.
// Usage:
//   pnpm --filter @genui/server migrate:status [-- --waive-file waivers.json] [--database-url URL] [--report out.json]
runStatusCli(process.argv.slice(2), process.env).then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(1);
  }
);

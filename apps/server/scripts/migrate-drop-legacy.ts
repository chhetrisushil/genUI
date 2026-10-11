import { runDropCli } from "../app/store/migrations/dropCli";

// THE IRREVERSIBLE DROP (6.3 X1). A dry run by default; the live run is `--confirm-irreversible`
// and is the operator's call, never an agent's. See README.md ("The legacy drop") for the runbook.
// Usage:
//   pnpm --filter @genui/server migrate:drop-legacy                      (dry run: runs everything, rolls back)
//   pnpm --filter @genui/server migrate:drop-legacy -- --export DIR      (read-only: JSONL + MANIFEST.json)
//   pnpm --filter @genui/server migrate:drop-legacy -- --confirm-irreversible --export-manifest DIR/MANIFEST.json --pgdump-sha256 HEX --operator ID
runDropCli(process.argv.slice(2), process.env).then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(1);
  }
);

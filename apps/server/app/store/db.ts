import * as path from "node:path";
import { Pool } from "pg";

// Load the repo-root .env (Node ≥21 ships process.loadEnvFile; values already
// present in the environment win).
try {
  process.loadEnvFile(path.resolve(__dirname, "../../../../.env"));
} catch {
  // no .env — rely on the ambient environment
}

export function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing required env var ${name} (see .env.example)`);
  return v;
}

export const LOOM_DB_URL = env(
  "DATABASE_URL_LOOM",
  "postgres://genui:genui_dev_password@localhost:5432/genui_loom"
);
export const DOMAIN_DB_URL = env(
  "DATABASE_URL_DOMAIN",
  "postgres://genui:genui_dev_password@localhost:5432/genui_domain"
);

/** App-state pool (schema "app" in genui_loom — alongside loom's event log). */
export const appDb = new Pool({ connectionString: LOOM_DB_URL, max: 8 });

/** Demo-domain pool (genui_domain — what the MCP tools query). */
export const domainDb = new Pool({ connectionString: DOMAIN_DB_URL, max: 8 });

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

#!/usr/bin/env node
// Scratch databases for the tests that must not touch the shared one (the pre-6.3 boot guard, 6.3 F5). Plain CommonJS on
// purpose: a test needs the database to exist AND DATABASE_URL_LOOM to point at it BEFORE any app
// module loads (the app opens its pools at import time), i.e. synchronously, inside `vi.hoisted`.
// That is only possible by running this as a child process (`execFileSync`).
//
//   node scratchDb.cjs create <tag>   -> prints {"name":..., "url":...}
//   node scratchDb.cjs drop <name>
//
// CREATE DATABASE needs a role that may: the test URL's own user (CI's `genui` is a superuser) or,
// on a local cluster where `genui` cannot, the cluster superuser `postgres` on the same host and port
// (the local cluster is trust-auth). The scratch database is OWNED by the test URL's user, so the app
// connects as it always does.
const path = require("node:path");
const { Pool } = require("pg");

try {
  process.loadEnvFile(path.resolve(__dirname, "../../../.env"));
} catch {
  // no .env: rely on the ambient environment
}
const DEFAULT_LOOM =
  "postgres://genui:genui_dev_password@localhost:5433/genui_loom?sslmode=disable";
const base = process.env.TEST_DATABASE_URL_LOOM || process.env.DATABASE_URL_LOOM || DEFAULT_LOOM;

function withDatabase(url, db, user) {
  const u = new URL(url);
  u.pathname = `/${db}`;
  if (user !== undefined) {
    u.username = user;
    u.password = "";
  }
  return u.toString();
}
const owner = decodeURIComponent(new URL(base).username).replace(/"/g, "");
const candidates = [
  { url: withDatabase(base, "postgres"), asOwner: true },
  { url: withDatabase(base, "postgres", "postgres"), asOwner: false },
];

async function create(tag) {
  const name = `genui_${tag}_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`bad scratch name ${name}`);
  let lastErr;
  for (const cand of candidates) {
    const admin = new Pool({ connectionString: cand.url, max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${name}${cand.asOwner ? "" : ` OWNER "${owner}"`}`);
      process.stdout.write(JSON.stringify({ name, url: withDatabase(base, name) }));
      return;
    } catch (e) {
      lastErr = e;
    } finally {
      await admin.end().catch(() => {});
    }
  }
  throw new Error(
    `cannot create a scratch database (tried the test role and "postgres"): ${lastErr?.message}`
  );
}

async function drop(name) {
  if (!/^genui_[a-z0-9_]+$/.test(name)) throw new Error(`refusing to drop ${name}`);
  for (const cand of candidates) {
    const admin = new Pool({ connectionString: cand.url, max: 1 });
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      return;
    } catch {
      // try the next role
    } finally {
      await admin.end().catch(() => {});
    }
  }
  throw new Error(`could not drop scratch database ${name}; drop it by hand`);
}

const [op, arg] = process.argv.slice(2);
(op === "create"
  ? create(arg)
  : op === "drop"
    ? drop(arg)
    : Promise.reject(new Error("usage: create <tag> | drop <name>"))
).catch((e) => {
  console.error(e.message);
  process.exit(1);
});

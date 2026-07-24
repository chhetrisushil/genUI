#!/usr/bin/env node
// Synthetic prober — validates a running genUI instance end-to-end over HTTP.
// Dependency-free (Node ≥18 fetch): runnable against any deployment (local, staging,
// prod) for post-deploy smoke checks, uptime probes, or CI gates.
//
//   node scripts/prober.mjs [baseUrl] [--user <id>] [--skip-generate] [--timeout <ms>]
//   PROBE_URL=https://genui.example.com node scripts/prober.mjs
//
// Runs: GET /api/health → POST /api/auth/login → GET /api/dashboards, and (unless
// --skip-generate) a POST /api/generate round-trip (exercises LLM + DB + hydrate —
// note: this creates a dashboard). Prints a per-check summary and exits 0 (all
// passed) or 1 (any failed) so it drops into a pipeline.

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const baseUrl = (
  args.find((a) => !a.startsWith("--") && !args[args.indexOf(a) - 1]?.startsWith("--")) ??
  process.env.PROBE_URL ??
  "http://localhost:8787"
).replace(/\/$/, "");
const user = opt("--user", process.env.PROBE_USER ?? "alice");
const timeoutMs = Number(opt("--timeout", process.env.PROBE_TIMEOUT_MS ?? "15000"));
const skipGenerate = flag("--skip-generate");

/** fetch with a hard per-request deadline so a hung instance fails fast. */
async function req(path, init = {}) {
  return fetch(`${baseUrl}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

/** Run a named check, timing it and capturing failure as a value (never throws). */
async function check(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    return { name, ok: true, ms: Date.now() - t0, detail };
  } catch (err) {
    return { name, ok: false, ms: Date.now() - t0, detail: String(err?.message ?? err) };
  }
}

async function main() {
  const checks = [];
  let token;

  checks.push(
    await check("health", async () => {
      const res = await req("/api/health");
      if (!res.ok) throw new Error(`status ${res.status}`);
      const body = await res.json();
      if (body.status !== "ok") throw new Error(`degraded: ${JSON.stringify(body)}`);
      return `db=${body.db} domainDb=${body.domainDb} mcp=${body.mcp}`;
    })
  );

  checks.push(
    await check("login", async () => {
      const res = await req("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId: user }),
      });
      if (!res.ok) throw new Error(`status ${res.status}`);
      token = (await res.json()).token;
      if (!token) throw new Error("no token in response");
      return `user=${user}`;
    })
  );

  if (token) {
    const auth = { authorization: `Bearer ${token}` };
    checks.push(
      await check("list dashboards", async () => {
        const res = await req("/api/dashboards", { headers: auth });
        if (!res.ok) throw new Error(`status ${res.status}`);
        const { dashboards } = await res.json();
        return `${dashboards.length} dashboard(s)`;
      })
    );

    if (!skipGenerate) {
      checks.push(
        await check("generate", async () => {
          const res = await req("/api/generate", {
            method: "POST",
            headers: { ...auth, "content-type": "application/json" },
            body: JSON.stringify({
              prompt: "prober smoke check",
              requestId: `probe-${Date.now()}`,
            }),
          });
          if (!res.ok) throw new Error(`status ${res.status}: ${(await res.text()).slice(0, 200)}`);
          const { dashboardId, layout } = await res.json();
          if (!dashboardId) throw new Error("no dashboardId");
          return `dashboard=${dashboardId} widgets=${layout?.components?.length ?? 0}`;
        })
      );
    }
  }

  const allOk = checks.every((c) => c.ok);
  console.log(`\nprobe → ${baseUrl}`);
  for (const c of checks) {
    console.log(
      `  ${c.ok ? "✓" : "✗"} ${c.name.padEnd(16)} ${String(c.ms).padStart(5)}ms  ${c.detail}`
    );
  }
  console.log(allOk ? "\nPROBE OK\n" : "\nPROBE FAILED\n");
  process.exit(allOk ? 0 : 1);
}

main().catch((err) => {
  console.error("prober crashed:", err);
  process.exit(1);
});

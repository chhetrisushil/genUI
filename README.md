# GenUI — Generative UI Platform

Natural-language intent → LLM-composed dashboards over MCP tools → compiled
deterministic blueprints (LLM-free reloads) → refine, share, fork.

Built on the [loom](../loom) framework (unpublished; consumed via pnpm `link:`
from the sibling checkout). Loom is treated as **frozen** at commit
`767cebf0ae89cfed0db7bdf3035beabf7c7e53c6` — rebuilding loom with breaking
changes may break this app.

## Stack

- **Runtime**: loom durable workflows (Postgres event log), MCP tools, QuickJS
  sandbox for reshaping scripts
- **LLM**: live Gemini (`gemini-2.5-flash` by default) via loom's GeminiProvider
- **Databases**: local Postgres 17 — `genui_loom` (durable log + app tables),
  `genui_domain` (seeded sales + inventory demo data)
- **Frontend**: Lit Web Components + Vite; headless vanilla-TS SDK with
  priority-batched hydration (P0/P1/P2, 50 ms debounce-and-collect)

## Getting started

```bash
cp .env.example .env      # then set GEMINI_API_KEY
pnpm install
pnpm dev                  # server :8787, web :5173
```

### Database

Two options — pick one and set `DATABASE_URL_LOOM` / `DATABASE_URL_DOMAIN` in
`.env` to match:

- **Dedicated local cluster (default in `.env`, port 5433)** — a Postgres
  instance under your own account, no superuser password, doesn't touch a
  system install:
  ```bash
  pnpm db:local:start     # init + start ~/.genui/pgdata on :5433 (re-run each session)
  pnpm db:setup           # create genui role + databases + seed
  # …later: pnpm db:local:stop
  ```
- **System Postgres (port 5432)** — point the `DATABASE_URL_*` at :5432, then:
  ```bash
  pnpm db:setup           # prompts for the postgres superuser password once
  ```

Demo users: **Alice** (all regions) and **Bob** (EMEA only) — used to
demonstrate RBAC-aware live blueprint sharing.

## Workspace

| Package | Purpose |
|---|---|
| `apps/server` | The loom app: flows, MCP domain server, HTTP + SSE API |
| `apps/web` | Lit + Vite frontend (never imports loom) |
| `packages/shared` | Public UI schema contract (opaque-handle boundary) |
| `packages/ui-sdk` | Headless client SDK: transport, hydration batching, state |
| `packages/widgets-lit` | Lit widget library with hand-rolled SVG charts |

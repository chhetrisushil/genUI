-- GenUI application state (schema "app" inside genui_loom).
-- Loom's own durable-log tables (loom_events etc.) are created separately by
-- migratePostgresStores at server boot.

CREATE SCHEMA IF NOT EXISTS app;

CREATE TABLE IF NOT EXISTS app.users (
  id              text PRIMARY KEY,
  name            text NOT NULL,
  allowed_regions text[] NOT NULL
);

INSERT INTO app.users (id, name, allowed_regions) VALUES
  ('alice', 'Alice', ARRAY['NA','EMEA','APAC','LATAM']),
  ('bob',   'Bob',   ARRAY['EMEA'])
ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, allowed_regions = EXCLUDED.allowed_regions;

CREATE TABLE IF NOT EXISTS app.dashboards (
  id                    text PRIMARY KEY,
  owner_id              text NOT NULL REFERENCES app.users(id),
  title                 text NOT NULL,
  status                text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','saved')),
  current_checkpoint_id text,
  forked_from           text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

-- One row per checkpoint. The content is the Experience it points at (version_hash + fields, added
-- by migrateAppTables); the pre-6.1 public_layout / private_manifest columns were dropped by
-- the one-time 6.3 drop (history in README.md) and a fresh database never has them; the boot
-- guard (store/legacyGuard.ts) refuses a database that still does.
CREATE TABLE IF NOT EXISTS app.checkpoints (
  id                   text PRIMARY KEY,
  dashboard_id         text NOT NULL REFERENCES app.dashboards(id) ON DELETE CASCADE,
  seq                  int  NOT NULL,
  kind                 text NOT NULL CHECK (kind IN ('generate','prompt','visual','repair','fork','restore')),
  label                text NOT NULL,
  parent_checkpoint_id text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (dashboard_id, seq)
);

CREATE TABLE IF NOT EXISTS app.snapshots (
  id            text PRIMARY KEY,
  dashboard_id  text NOT NULL REFERENCES app.dashboards(id) ON DELETE CASCADE,
  checkpoint_id text NOT NULL,
  data          jsonb NOT NULL,  -- frozen opaqueHandle -> CanonicalDataShape map
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app.share_links (
  token         text PRIMARY KEY,
  dashboard_id  text NOT NULL REFERENCES app.dashboards(id) ON DELETE CASCADE,
  mode          text NOT NULL CHECK (mode IN ('live','snapshot')),
  checkpoint_id text NOT NULL,
  snapshot_id   text,
  created_by    text NOT NULL REFERENCES app.users(id),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app.notifications (
  id         text PRIMARY KEY,
  user_id    text,  -- null = broadcast to all users
  type       text NOT NULL,
  payload    jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  read       boolean NOT NULL DEFAULT false
);

-- Baselines for MCP tool change detection (poll + hash, flap guard).
CREATE TABLE IF NOT EXISTS app.tool_baselines (
  tool_name   text PRIMARY KEY,
  schema_hash text NOT NULL,
  description text NOT NULL DEFAULT '',
  first_seen  timestamptz NOT NULL DEFAULT now(),
  last_seen   timestamptz NOT NULL DEFAULT now(),
  miss_count  int NOT NULL DEFAULT 0,
  -- candidate tools await N consecutive sightings before being announced
  sightings   int NOT NULL DEFAULT 1,
  announced   boolean NOT NULL DEFAULT false
);

import type { Pool } from "pg";
import { addNewHashChecks } from "./newHashChecks";

// Idempotent app-schema migration run at boot (after loom's store migration).
// Keeps existing databases current without a full `pnpm db:setup` — every
// statement is IF NOT EXISTS / additive. Base tables come from
// scripts/app-tables.sql on fresh setups; Flow 2 additions live here.

/**
 * Additive tables and columns of the authoring rehash migration (6.2 / A3), kept apart so the
 * migration can create them on its own connection (inside its transaction: a dry run creates
 * nothing). Every statement is IF NOT EXISTS; none rewrites a row.
 *  - authoring_hash_map gains the per-version PROOF: proven, a digest of the proof, its findings.
 *  - authoring_order_key_map: the family order-key re-key map (old key -> new key), empty in practice.
 *  - authoring_report_map: old presubmit report hash -> recomputed one (non-unique new side: two old
 *    versions that collide on a new hash can produce the same new report).
 *  - authoring_migration_audit: one row per approval/promotion carried or refused, per quarantine,
 *    collision and correction; the id is deterministic so a re-run refreshes instead of duplicating.
 *  - blueprint_promotions.migration_status: 'uncarried' marks a promotion the migration could not
 *    prove; the production pointer ignores it (store/governance.ts getProduction).
 */
export const AUTHORING_REHASH_DDL = `
    ALTER TABLE app.authoring_hash_map ADD COLUMN IF NOT EXISTS proven boolean;
    ALTER TABLE app.authoring_hash_map ADD COLUMN IF NOT EXISTS proof_digest text;
    ALTER TABLE app.authoring_hash_map ADD COLUMN IF NOT EXISTS proof jsonb;
    ALTER TABLE app.authoring_hash_map ADD COLUMN IF NOT EXISTS migration_id text;
    CREATE TABLE IF NOT EXISTS app.authoring_order_key_map (
      family_id text NOT NULL,
      old_key   text NOT NULL,
      new_key   text NOT NULL,
      PRIMARY KEY (family_id, old_key)
    );
    CREATE TABLE IF NOT EXISTS app.authoring_report_map (
      old_report text PRIMARY KEY,
      new_report text NOT NULL,
      old_version text NOT NULL,
      new_version text NOT NULL,
      migration_id text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS app.authoring_migration_audit (
      id           text PRIMARY KEY,
      kind         text NOT NULL,
      subject_id   text NOT NULL,
      old          jsonb,
      new          jsonb,
      migration_id text NOT NULL,
      created_at   timestamptz NOT NULL DEFAULT now()
    );
    -- Append-only per RUN: the id carries the run, a clash does nothing.
    ALTER TABLE app.authoring_migration_audit ADD COLUMN IF NOT EXISTS run_id text NOT NULL DEFAULT '';
    CREATE INDEX IF NOT EXISTS idx_authoring_audit_kind ON app.authoring_migration_audit (kind, subject_id);
    ALTER TABLE app.blueprint_promotions ADD COLUMN IF NOT EXISTS migration_status text;
`;

export async function migrateAppTables(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE SCHEMA IF NOT EXISTS app;

    -- Draft → Publish lifecycle: a dashboard is "published" when it points at
    -- the checkpoint end-users see; head may advance ahead of it (draft changes).
    ALTER TABLE app.dashboards ADD COLUMN IF NOT EXISTS published_checkpoint_id text;
    ALTER TABLE app.dashboards ADD COLUMN IF NOT EXISTS published_at timestamptz;

    -- Cumulative LLM tokens spent on this dashboard (generation + every refine),
    -- so the studio can show a running total and each refine its own cost.
    ALTER TABLE app.dashboards ADD COLUMN IF NOT EXISTS total_input_tokens bigint NOT NULL DEFAULT 0;
    ALTER TABLE app.dashboards ADD COLUMN IF NOT EXISTS total_output_tokens bigint NOT NULL DEFAULT 0;

    -- Region scope frozen into a snapshot: the regions the sharer's data was
    -- scoped to at freeze time. A snapshot recipient may only open it if their
    -- allowed regions cover this scope, so frozen data can't leak cross-region.
    ALTER TABLE app.snapshots ADD COLUMN IF NOT EXISTS scope_regions text[];

    -- Checkpoint kinds grew (remap, publish) — drop the closed CHECK so kinds
    -- stay open-ended (the app is the source of truth for valid kinds now).
    ALTER TABLE app.checkpoints DROP CONSTRAINT IF EXISTS checkpoints_kind_check;

    -- Dual-mode sharing: a draft link grants 'review' (preview + comment) or
    -- 'edit' (co-author) access, orthogonal to live/snapshot mode.
    ALTER TABLE app.share_links ADD COLUMN IF NOT EXISTS access text NOT NULL DEFAULT 'review';

    -- Optional share-link expiry (null = never). Revocation deletes the row.
    ALTER TABLE app.share_links ADD COLUMN IF NOT EXISTS expires_at timestamptz;

    -- Schema-driven comments: keyed by component_id, so a pin follows its widget
    -- when the layout is rearranged (component_id is null for board-level notes).
    CREATE TABLE IF NOT EXISTS app.comments (
      id           text PRIMARY KEY,
      dashboard_id text NOT NULL REFERENCES app.dashboards(id) ON DELETE CASCADE,
      component_id text,
      author_id    text NOT NULL REFERENCES app.users(id),
      body         text NOT NULL,
      resolved     boolean NOT NULL DEFAULT false,
      created_at   timestamptz NOT NULL DEFAULT now(),
      resolved_at  timestamptz
    );
    CREATE INDEX IF NOT EXISTS idx_comments_dash ON app.comments (dashboard_id);

    -- How each generation ended (compose/outcome.ts). One row per /api/generate,
    -- written on the success, degraded AND failure paths, so a quality baseline
    -- is computed over every attempt rather than only the ones that worked.
    -- No FK to dashboards: a generation that failed never created one, and that
    -- is precisely the row a baseline must not lose.
    CREATE TABLE IF NOT EXISTS app.generation_outcomes (
      id              text PRIMARY KEY,
      user_id         text NOT NULL,
      dashboard_id    text,
      model           text NOT NULL,
      result          text NOT NULL,
      attempts        int  NOT NULL,
      parse_retries   int  NOT NULL,
      widgets_planned int  NOT NULL,
      widgets_kept    int  NOT NULL,
      failure_kinds   text[] NOT NULL DEFAULT '{}',
      -- The live model did NOT answer this one: it degraded to the canned
      -- offline plan (quota, outage). That plan validates perfectly, so these
      -- rows are always 'clean' and would make the baseline look best exactly
      -- when the model is unavailable. Excluded from stats by default.
      degraded        boolean NOT NULL DEFAULT false,
      created_at      timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE app.generation_outcomes
      ADD COLUMN IF NOT EXISTS degraded boolean NOT NULL DEFAULT false;
    -- Every query is "this window, optionally one model", ordered by time.
    CREATE INDEX IF NOT EXISTS idx_generation_outcomes_at
      ON app.generation_outcomes (created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_generation_outcomes_model_at
      ON app.generation_outcomes (model, created_at DESC);

    -- Native A/B testing: two checkpoints of a dashboard as variants A/B.
    CREATE TABLE IF NOT EXISTS app.experiments (
      id                   text PRIMARY KEY,
      name                 text NOT NULL,
      dashboard_id         text NOT NULL REFERENCES app.dashboards(id) ON DELETE CASCADE,
      variant_a_checkpoint text NOT NULL,
      variant_b_checkpoint text NOT NULL,
      goal                 text NOT NULL DEFAULT 'Primary action',
      split                int  NOT NULL DEFAULT 50,
      status               text NOT NULL DEFAULT 'running',
      created_by           text NOT NULL REFERENCES app.users(id),
      created_at           timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS app.experiment_exposures (
      experiment_id text NOT NULL REFERENCES app.experiments(id) ON DELETE CASCADE,
      user_key      text NOT NULL,
      variant       text NOT NULL,
      exposed_at    timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (experiment_id, user_key)
    );
    CREATE TABLE IF NOT EXISTS app.experiment_conversions (
      id            text PRIMARY KEY,
      experiment_id text NOT NULL REFERENCES app.experiments(id) ON DELETE CASCADE,
      variant       text NOT NULL,
      user_key      text NOT NULL,
      created_at    timestamptz NOT NULL DEFAULT now()
    );
    -- Results roll-up filters+groups conversions by experiment; without this it
    -- sequential-scans the whole table on every (polled) results read.
    CREATE INDEX IF NOT EXISTS idx_exp_conversions_exp
      ON app.experiment_conversions (experiment_id, variant);

    -- Widget-level A/B: an experiment can test one widget (scope 'widget') vs a
    -- whole dashboard (scope 'dashboard'); component_id names the tested widget.
    ALTER TABLE app.experiments ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'dashboard';
    ALTER TABLE app.experiments ADD COLUMN IF NOT EXISTS component_id text;

    -- A2UI durable chat surface: the ordered A2UI patch log per dashboard. The
    -- conversation is reconstructed by folding these patches (applyA2UIPatches),
    -- so it survives reloads/restarts instead of living only in the client.
    CREATE TABLE IF NOT EXISTS app.chat_patches (
      id           bigserial PRIMARY KEY,
      dashboard_id text NOT NULL REFERENCES app.dashboards(id) ON DELETE CASCADE,
      patch        jsonb NOT NULL,
      created_at   timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_chat_patches_dash ON app.chat_patches (dashboard_id, id);

    -- A2UI durable agent-answer surface: the ordered A2UI patch log per dashboard,
    -- authored by an agent turn (createSurfaceEmitter → SURFACE_PATCH) and bridged
    -- here from loom's event log by config.ts onEvent. This table is the sole
    -- authoritative read store — keyed by the domain entity (dashboard), not the
    -- ephemeral execution — so a rich analysis panel survives reloads/restarts and
    -- folds like the chat surface. See surface/agentSurface.ts.
    CREATE TABLE IF NOT EXISTS app.agent_surface_patches (
      id           bigserial PRIMARY KEY,
      dashboard_id text NOT NULL REFERENCES app.dashboards(id) ON DELETE CASCADE,
      patch        jsonb NOT NULL,
      created_at   timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_agent_surface_patches_dash ON app.agent_surface_patches (dashboard_id, id);

    -- A2UI durable notifications surface. target is the recipient user id
    -- (a per-user surface) or __broadcast for everyone. Read-state is an
    -- event-sourced readAt pointer set per user (so one user marking a
    -- broadcast read does not hide it for others, unlike a shared read flag).
    CREATE TABLE IF NOT EXISTS app.notification_patches (
      id         bigserial PRIMARY KEY,
      target     text NOT NULL,
      patch      jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_notification_patches_target ON app.notification_patches (target, id);

    -- Per-user notification read pointer: a single mutable row (upsert), so
    -- read-state doesn't grow the append log on every bell-open.
    CREATE TABLE IF NOT EXISTS app.notification_reads (
      user_id text PRIMARY KEY REFERENCES app.users(id) ON DELETE CASCADE,
      read_at timestamptz NOT NULL DEFAULT now()
    );

    -- Revoked bearer tokens (logout). Durable so revocations survive restarts;
    -- loaded into an in-memory cache at boot and pruned once expired.
    CREATE TABLE IF NOT EXISTS app.revoked_tokens (
      jti        text PRIMARY KEY,
      expires_at timestamptz NOT NULL
    );

    -- Operator kill switch flags (killSwitch.ts): one row per engaged stop, read by every
    -- replica before each effect. scope system uses key '' (the primary key cannot hold NULL).
    CREATE TABLE IF NOT EXISTS app.kill_switch (
      scope   text NOT NULL CHECK (scope IN ('system', 'tenant', 'workflow')),
      key     text NOT NULL DEFAULT '',
      reason  text NOT NULL,
      set_by  text NOT NULL,
      set_at  timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (scope, key)
    );

    -- Optional per-user password hash (scrypt), used when GENUI_AUTH_MODE=password.
    ALTER TABLE app.users ADD COLUMN IF NOT EXISTS password_hash text;

    -- Legacy code generation: a compiled blueprint packaged as a changelist
    -- routed to an owning team (files stored inline).
    CREATE TABLE IF NOT EXISTS app.changelists (
      id           text PRIMARY KEY,
      dashboard_id text NOT NULL REFERENCES app.dashboards(id) ON DELETE CASCADE,
      title        text NOT NULL,
      target       text NOT NULL,
      team         text NOT NULL DEFAULT 'web-platform',
      status       text NOT NULL DEFAULT 'open',
      summary      text NOT NULL DEFAULT '',
      files        jsonb NOT NULL,
      created_by   text NOT NULL REFERENCES app.users(id),
      created_at   timestamptz NOT NULL DEFAULT now()
    );
    -- The changelist list view filters by creator and sorts by recency.
    CREATE INDEX IF NOT EXISTS idx_changelists_creator
      ON app.changelists (created_by, created_at DESC);

    -- User-registered ("bring your own") components: an owner-scoped catalogue
    -- the agent composes with. Loaded into the in-memory per-owner registry at
    -- boot and on each write. definition holds the full UserComponentInput
    -- (render tree/code, dataShape, sizing, goodFor). One type per owner.
    CREATE TABLE IF NOT EXISTS app.user_components (
      id         text PRIMARY KEY,
      owner_id   text NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
      type       text NOT NULL,
      definition jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (owner_id, type)
    );

    -- ── Developer-console: applications, page membership, public links ────────
    -- An "application" is a target web app a developer builds pages for. Pages
    -- (dashboards) belong to one application and are arranged into its navigation.
    -- nav is an ordered [{dashboardId, label}] list stored inline (arranging nav
    -- = one atomic UPDATE); dangling/unpublished entries are filtered at read time.
    -- Upgrade path if per-item querying is ever needed: promote to a table
    -- app.app_nav_items(application_id, dashboard_id, label, position).
    CREATE TABLE IF NOT EXISTS app.applications (
      id                      text PRIMARY KEY,
      owner_id                text NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
      name                    text NOT NULL,
      slug                    text NOT NULL UNIQUE,
      nav                     jsonb NOT NULL DEFAULT '[]',
      allowed_frame_ancestors text[] NOT NULL DEFAULT ARRAY['*'],
      created_at              timestamptz NOT NULL DEFAULT now(),
      updated_at              timestamptz NOT NULL DEFAULT now()
    );
    -- Per-application style guide: brand render tokens ({tokens:{...}, guide:"..."}).
    ALTER TABLE app.applications ADD COLUMN IF NOT EXISTS style jsonb NOT NULL DEFAULT '{}';

    -- Per-viewer scoping (NFR3): when viewer_auth_required is on, a published page
    -- hydrates under the EXTERNAL viewer identity asserted by an HMAC token the
    -- embedding app mints with viewer_auth_secret (never returned to clients),
    -- instead of under the publisher. Off by default = the publisher-scoped model.
    ALTER TABLE app.applications ADD COLUMN IF NOT EXISTS viewer_auth_secret text;
    ALTER TABLE app.applications
      ADD COLUMN IF NOT EXISTS viewer_auth_required boolean NOT NULL DEFAULT false;

    -- A page = a dashboard that belongs to an application (nullable: a plain
    -- dashboard has no application). SET NULL so deleting an app orphans, not drops.
    ALTER TABLE app.dashboards
      ADD COLUMN IF NOT EXISTS application_id text REFERENCES app.applications(id) ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS idx_dashboards_application ON app.dashboards (application_id);

    -- Public links: the unguessable token an external web app links/iframes. The
    -- token points at the DASHBOARD (not a checkpoint), so serving reads the current
    -- published_checkpoint_id and republishing keeps the URL stable. Hydration runs
    -- under publisher_id (the page owner) — deliberately NOT the anonymous viewer.
    -- Kept separate from app.share_links: share links hydrate as the VIEWER; public
    -- links hydrate as the PUBLISHER, so the two auth models stay physically apart.
    CREATE TABLE IF NOT EXISTS app.published_links (
      token        text PRIMARY KEY,
      dashboard_id text NOT NULL UNIQUE REFERENCES app.dashboards(id) ON DELETE CASCADE,
      publisher_id text NOT NULL REFERENCES app.users(id),
      created_at   timestamptz NOT NULL DEFAULT now(),
      revoked_at   timestamptz
    );

    -- ── Authoring platform: lineages, the operation log, governance (developer workflow) ──
    -- A "lineage" names a line of authoring history. Its versions are sealed Experiences in
    -- app.authoring_versions (below); every authoring mutation is a semantic Operation, never a
    -- state diff, so fork/scrub/rebase/merge are all expressions of one substrate.
    -- The pre-6.2 version table (app.blueprint_versions) is NOT created here: a fresh database
    -- never had it, and the boot guard (store/legacyGuard.ts) refuses a database that still holds it.
    CREATE TABLE IF NOT EXISTS app.blueprint_lineages (
      id              text PRIMARY KEY,
      title           text NOT NULL,
      owner_id        text NOT NULL,
      genesis_version text NOT NULL,              -- the op-less root the log replays from
      head_version    text NOT NULL,
      forked_from     text,                       -- parent lineage's barrier version
      source_kind     text NOT NULL DEFAULT 'prompt',
      created_at      timestamptz NOT NULL DEFAULT now(),
      updated_at      timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_bp_lineages_owner ON app.blueprint_lineages (owner_id);

    -- The operation log = the event log (design tenet #4). seq is per-lineage
    -- monotonic; a version is a replay barrier. prompt ops carry their
    -- materialized primitives so scrub is a pure fold (zero model invocations).
    CREATE TABLE IF NOT EXISTS app.blueprint_operations (
      id             text PRIMARY KEY,
      blueprint_id   text NOT NULL REFERENCES app.blueprint_lineages(id) ON DELETE CASCADE,
      seq            int NOT NULL,
      base_version   text NOT NULL,
      result_version text NOT NULL,
      op             jsonb NOT NULL,
      author         text NOT NULL,
      created_at     timestamptz NOT NULL DEFAULT now(),
      UNIQUE (blueprint_id, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_bp_ops_lineage ON app.blueprint_operations (blueprint_id, seq);

    -- ── Governance pipeline: presubmit → approval → promote (design §7/§8) ──────
    -- Nothing reaches production without passing a machine-checkable gate whose
    -- evidence is content-addressed and bound to the artifact (tenet #3).
    CREATE TABLE IF NOT EXISTS app.presubmit_reports (
      report_hash  text PRIMARY KEY,          -- sha256 of the canonical report content
      blueprint_id text NOT NULL,
      version_hash text NOT NULL,
      verdict      text NOT NULL,             -- 'pass' | 'fail'
      checks       jsonb NOT NULL,
      created_by   text NOT NULL,
      created_at   timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_presubmit_version ON app.presubmit_reports (version_hash, created_at DESC);

    -- Approval is a durable, resumable suspension bound to the content-addressed
    -- pair (version_hash, report_hash) — approving stale evidence is structurally
    -- impossible. execution_id addresses the suspended loom run (survives restart).
    CREATE TABLE IF NOT EXISTS app.approvals (
      id             text PRIMARY KEY,
      blueprint_id   text NOT NULL REFERENCES app.blueprint_lineages(id) ON DELETE CASCADE,
      version_hash   text NOT NULL,
      report_hash    text NOT NULL,
      status         text NOT NULL DEFAULT 'pending', -- pending | approved | rejected
      required_quorum int NOT NULL DEFAULT 1,
      approvers      jsonb NOT NULL DEFAULT '[]',      -- allowed approver ids ([] = anyone)
      execution_id   text NOT NULL,
      created_by     text NOT NULL,
      created_at     timestamptz NOT NULL DEFAULT now(),
      decided_at     timestamptz
    );
    CREATE INDEX IF NOT EXISTS idx_approvals_blueprint ON app.approvals (blueprint_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_approvals_pending_inbox ON app.approvals (created_at DESC, id DESC) WHERE status = 'pending';
    -- Retention pins the run an approval names (its APPROVAL_GRANTED is the audit record); the pin asks by execution id.
    CREATE INDEX IF NOT EXISTS idx_approvals_execution ON app.approvals (execution_id);
    -- Where the scheduled retention pass resumes its walk over the loom log (one row; see retention.ts).
    CREATE TABLE IF NOT EXISTS app.retention_cursor (
      name       text PRIMARY KEY,
      cursor     text,
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS app.approval_votes (
      id          text PRIMARY KEY,
      approval_id text NOT NULL REFERENCES app.approvals(id) ON DELETE CASCADE,
      approver    text NOT NULL,
      decision    text NOT NULL,              -- 'approve' | 'reject'
      comment     text,
      created_at  timestamptz NOT NULL DEFAULT now(),
      UNIQUE (approval_id, approver)
    );

    -- Promotion advances a mutable production pointer; rollback is a pointer move.
    -- Append-only, so the current production version = the newest row and the full
    -- promote/rollback history is preserved for forensics.
    CREATE TABLE IF NOT EXISTS app.blueprint_promotions (
      id           text PRIMARY KEY,
      blueprint_id text NOT NULL REFERENCES app.blueprint_lineages(id) ON DELETE CASCADE,
      version_hash text NOT NULL,
      report_hash  text NOT NULL,
      approval_id  text NOT NULL,
      action       text NOT NULL,             -- 'promote' | 'rollback'
      actor        text NOT NULL,
      created_at   timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_promotions_blueprint ON app.blueprint_promotions (blueprint_id, created_at DESC);

    -- A login-free public link to a blueprint's PRODUCTION version. One token per
    -- lineage (stable URL); the token always resolves to whatever the production
    -- pointer currently points at, so a rollback moves what the link serves.
    -- Which dashboard a Slack thread is about, so a reply means "change THAT
    -- one" across a bot restart. Keyed by channel+thread, not by dashboard: the
    -- same dashboard can be discussed in several threads.
    CREATE TABLE IF NOT EXISTS app.slack_threads (
      thread_key   text PRIMARY KEY,
      dashboard_id text NOT NULL REFERENCES app.dashboards(id) ON DELETE CASCADE,
      created_at   timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS app.authoring_public_links (
      token        text PRIMARY KEY,
      blueprint_id text NOT NULL UNIQUE REFERENCES app.blueprint_lineages(id) ON DELETE CASCADE,
      publisher_id text NOT NULL,
      created_at   timestamptz NOT NULL DEFAULT now(),
      revoked_at   timestamptz
    );

    -- ── loom-ui dashboard path (slice 6.1) ────────────────────────────────────
    -- Content-addressed bytes: sealed Experiences and QuickJS reshape scripts.
    CREATE TABLE IF NOT EXISTS app.content_blobs (
      address    text PRIMARY KEY,
      bytes      bytea NOT NULL,
      size       int NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    -- A sealed Experience by its versionHash; the blob is the bytes putExperience wrote.
    CREATE TABLE IF NOT EXISTS app.experience_versions (
      version_hash text PRIMARY KEY,
      dashboard_id text NOT NULL,             -- advisory (first writer wins); authorise via the checkpoint's dashboard
      content_ref  text NOT NULL REFERENCES app.content_blobs(address),
      created_at   timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_experience_versions_dash ON app.experience_versions (dashboard_id);
    -- A checkpoint points at a version; NULL = archived (no Experience to serve: the viewer routes answer 410).
    ALTER TABLE app.checkpoints ADD COLUMN IF NOT EXISTS version_hash text REFERENCES app.experience_versions(version_hash);
    ALTER TABLE app.checkpoints ADD COLUMN IF NOT EXISTS fields jsonb;
    CREATE INDEX IF NOT EXISTS idx_checkpoints_version_hash ON app.checkpoints (version_hash);
    -- Retention: every blob a version needs — its own bytes and each QuickJS script its
    -- providers name — so deleting a dashboard deletes exactly what nothing else references.
    -- The blob FK makes a write that races a deletion fail loudly, never dangle.
    CREATE TABLE IF NOT EXISTS app.experience_refs (
      version_hash text NOT NULL REFERENCES app.experience_versions(version_hash) ON DELETE CASCADE,
      blob_address text NOT NULL REFERENCES app.content_blobs(address),
      PRIMARY KEY (version_hash, blob_address)
    );
    CREATE INDEX IF NOT EXISTS idx_experience_refs_blob ON app.experience_refs (blob_address);
    -- When a version's references were recorded (NULL: not yet — the boot backfill visits it once).
    ALTER TABLE app.experience_versions ADD COLUMN IF NOT EXISTS refs_recorded_at timestamptz;
    -- The editor-only detail behind a checkpoint's neutral label (the generate prompt): shown to
    -- the owner and editors, never to a viewer (user ruling, provider privacy). NULL on rows
    -- written before it existed — those labels are redacted on the way out instead.
    ALTER TABLE app.checkpoints ADD COLUMN IF NOT EXISTS editor_label text;
    -- Who has opened a dashboard through which share link: the audience its live SSE events
    -- reach, beside the owner, at the MOST privileged of that user's live links (a co-author
    -- revisiting an old review link stays a co-author; revoking one link leaves the others).
    -- A row goes with its link, its user and its dashboard; an expired link drops out through
    -- the join.
    CREATE TABLE IF NOT EXISTS app.share_recipients (
      dashboard_id text NOT NULL REFERENCES app.dashboards(id) ON DELETE CASCADE,
      user_id      text NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
      token        text NOT NULL REFERENCES app.share_links(token) ON DELETE CASCADE,
      seen_at      timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (dashboard_id, user_id, token)
    );
    CREATE INDEX IF NOT EXISTS idx_share_recipients_token ON app.share_recipients (token);
    -- ── loom-ui authoring path (slice 6.2 / A2) ───────────────────────────────
    -- Sealed authoring Experiences. DELIBERATELY not app.experience_versions: that table is
    -- swept (sweepOrphanVersions reaps any version no checkpoint references), and nothing in the
    -- checkpoint world references an authoring version. The bytes live in app.content_blobs, the
    -- row denormalises what listing/graphing needs (so they never load a blob). lineage_id is
    -- the Experience's experienceId, which is INSIDE the hash: a version has exactly one owner.
    CREATE TABLE IF NOT EXISTS app.authoring_versions (
      version_hash text PRIMARY KEY,
      lineage_id   text NOT NULL,
      parents      jsonb NOT NULL,
      author       text NOT NULL,
      source_kind  text NOT NULL,
      seq          bigint GENERATED ALWAYS AS IDENTITY,
      created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
      content_ref  text NOT NULL REFERENCES app.content_blobs(address)
    );
    CREATE INDEX IF NOT EXISTS idx_authoring_versions_lineage ON app.authoring_versions (lineage_id, seq);
    -- The reference-aware delete and collectUnreferenced ask "which version names this blob as its bytes".
    CREATE INDEX IF NOT EXISTS idx_authoring_versions_content_ref ON app.authoring_versions (content_ref);
    -- Every blob an authoring version needs: its own bytes and each QuickJS script its providers
    -- name. collectUnreferenced and the content store's delete both consult this table, so a
    -- script shared with a dashboard survives that dashboard's deletion.
    CREATE TABLE IF NOT EXISTS app.authoring_version_refs (
      version_hash text NOT NULL REFERENCES app.authoring_versions(version_hash) ON DELETE CASCADE,
      blob_address text NOT NULL REFERENCES app.content_blobs(address),
      PRIMARY KEY (version_hash, blob_address)
    );
    CREATE INDEX IF NOT EXISTS idx_authoring_version_refs_blob ON app.authoring_version_refs (blob_address);
    -- The rehash migration's (A3) old -> new map AND the sidecar the Experience cannot carry: the
    -- old vocabulary floor, the old parents, the old blueprint id. Old -> new is MANY-TO-ONE (two
    -- floors, or a bare "Revenue" versus {key,defaultMessage}, can seal to one hash), so new_hash
    -- is deliberately NOT unique: a collision is recorded and reported, never a primary-key crash.
    CREATE TABLE IF NOT EXISTS app.authoring_hash_map (
      old_hash          text PRIMARY KEY,
      new_hash          text NOT NULL REFERENCES app.authoring_versions(version_hash),
      lineage_id        text NOT NULL,
      legacy_blueprint_id text,
      legacy_parents    jsonb NOT NULL DEFAULT '[]',
      legacy_floor      jsonb,
      findings          jsonb NOT NULL DEFAULT '[]',
      converted_at      timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_authoring_hash_map_new ON app.authoring_hash_map (new_hash);
    ${AUTHORING_REHASH_DDL}
    -- The orphan sweep's watermark (app/orphans.ts): how far the last COMPLETE sweep's coverage
    -- reaches, so the next one folds only the executions touched since. Losing the row is safe —
    -- the next sweep is a full pass, which writes it again.
    CREATE TABLE IF NOT EXISTS app.orphan_sweep_watermark (
      name         text PRIMARY KEY,
      watermark_ms bigint NOT NULL,
      updated_at   timestamptz NOT NULL DEFAULT now()
    );
    -- One-off data migrations (scripts under apps/server/scripts) record their run here.
    CREATE TABLE IF NOT EXISTS app.schema_migrations (
      id         text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now(),
      report     jsonb
    );
  `);
  // A database that never had the pre-6.2 version table (a fresh one, or one the 6.3 drop already
  // converted) gets the same CHECKs the drop adds, so the two end in the SAME schema and no `v_`
  // pointer can be written by any code path. A pre-drop database (blueprint_versions still there) must
  // not: its lineages legitimately hold `v_` hashes until the drop migration converts the last of them.
  const { rows } = await pool.query<{ fresh: boolean }>(
    "SELECT to_regclass('app.blueprint_versions') IS NULL AS fresh"
  );
  if (rows[0]?.fresh === true) await addNewHashChecks(pool, { strict: false });
}

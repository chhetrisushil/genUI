import { scripts } from "../wiring";
import { PgContentStore, type Queryable } from "./content";
import { appDb } from "./db";
import { experienceBlobs } from "./experiences";

/**
 * Put Postgres (`app.content_blobs`) behind both tiered content stores: reshape scripts (the
 * sandbox resolves a provider's `scriptRef` here) and sealed Experiences (checkpoint versions,
 * which `app.experience_versions` FK-references). Every process that reads or writes
 * checkpoints calls this once after the migration — the server (main.ts), the operator scripts
 * (scripts/boot-tools.ts) and the in-process test harnesses — or a version written elsewhere is
 * unreadable and one written here cannot be recorded.
 */
export function attachDurableContent(db: Queryable = appDb): void {
  scripts.attach(new PgContentStore(db));
  experienceBlobs.attach(new PgContentStore(db));
}

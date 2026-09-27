import {
  type ContentRef,
  type ContentStore,
  InMemoryContentStore,
  contentAddress,
} from "@loom/plugin-content";
import type { Pool } from "pg";

/** A pool or a transaction's client: writing through the client puts blobs inside that transaction. */
export type Queryable = Pick<Pool, "query">;

// ── Content-addressed blobs in Postgres ──────────────────────────────────────
// Two things are content-addressed on the dashboard path: a sealed Experience (its bytes,
// put by loom-ui's `putExperience`, read back through `getExperience`'s tamper check) and a
// QuickJS reshape script (a provider's `scriptRef` is the address the sandbox resolves). Both
// must survive a restart, so the store behind them is this table. It is app infrastructure
// (loom's ContentStore SPI, ADR 0046, anticipates backends); a later PR may upstream it.

export class PgContentStore implements ContentStore {
  constructor(private readonly pool: Queryable) {}

  async put(bytes: Uint8Array): Promise<ContentRef> {
    const address = contentAddress(bytes);
    await this.pool.query(
      "INSERT INTO app.content_blobs (address, bytes, size) VALUES ($1, $2, $3) ON CONFLICT (address) DO NOTHING",
      [address, Buffer.from(bytes), bytes.length]
    );
    return { __loomContent: address, size: bytes.length };
  }

  async get(ref: ContentRef): Promise<Uint8Array | null> {
    const { rows } = await this.pool.query(
      "SELECT bytes FROM app.content_blobs WHERE address = $1",
      [ref.__loomContent]
    );
    const buf = rows[0]?.bytes as Buffer | undefined;
    return buf === undefined ? null : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  async delete(ref: ContentRef): Promise<void> {
    try {
      await this.pool.query("DELETE FROM app.content_blobs WHERE address = $1", [
        ref.__loomContent,
      ]);
    } catch (err) {
      if ((err as { code?: string }).code === FOREIGN_KEY_VIOLATION) {
        throw new ContentStillReferencedError(ref.__loomContent, err);
      }
      throw err;
    }
  }
}

/** Postgres SQLSTATE for a foreign-key violation. */
const FOREIGN_KEY_VIOLATION = "23503";

/** A blob cannot be erased while a row (e.g. `app.experience_versions`) still references it. */
export class ContentStillReferencedError extends Error {
  constructor(
    readonly address: string,
    cause?: unknown
  ) {
    super(`content still referenced: ${address}`, { cause });
    this.name = "ContentStillReferencedError";
  }
}

/**
 * Memory in front of an OPTIONAL durable backend. Unit tests and the offline harness run with
 * nothing attached (the sandbox and `ensureScript` share one in-memory store exactly as before);
 * the server attaches Postgres at boot, after the migration, so a script or an artifact written
 * by one process is readable by the next. Reads fill the memory tier; writes go through.
 */
export class TieredContentStore implements ContentStore {
  private durable: ContentStore | undefined;
  constructor(private memory: ContentStore = new InMemoryContentStore()) {}

  attach(durable: ContentStore): void {
    this.durable = durable;
  }
  detach(): void {
    this.durable = undefined;
  }
  /** Tests only: forget the memory tier, so the next read goes to the durable backend. */
  clearMemory(): void {
    this.memory = new InMemoryContentStore();
  }

  async put(bytes: Uint8Array): Promise<ContentRef> {
    // Durable FIRST: if it throws, memory stays untouched, so a blob is never served
    // from memory as though it had been persisted (a crash would then lose it silently).
    if (this.durable !== undefined) await this.durable.put(bytes);
    return this.memory.put(bytes);
  }

  async get(ref: ContentRef): Promise<Uint8Array | null> {
    const hit = await this.memory.get(ref);
    if (hit !== null) return hit;
    const cold = await this.durable?.get(ref);
    if (cold === undefined || cold === null) return null;
    await this.memory.put(cold);
    return cold;
  }

  async delete(ref: ContentRef): Promise<void> {
    await this.memory.delete(ref);
    await this.durable?.delete(ref);
  }
}

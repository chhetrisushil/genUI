import { type ContentRef, type ContentStore, contentAddress } from "@loomwork/plugin-content";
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

  /**
   * Reference-aware: a blob that a version still needs (its own bytes, or a script one of its
   * providers names — `app.experience_refs`, or an authoring version's — `app.authoring_version_refs`)
   * is KEPT; anything else is deleted. Dashboard
   * retention (`deleteDashboard` → `collectUnreferenced`) is the path that erases content.
   */
  async delete(ref: ContentRef): Promise<void> {
    await this.pool.query(
      `DELETE FROM app.content_blobs b WHERE b.address = $1
         AND NOT EXISTS (SELECT 1 FROM app.experience_refs r WHERE r.blob_address = b.address)
         AND NOT EXISTS (SELECT 1 FROM app.experience_versions v WHERE v.content_ref = b.address)
         AND NOT EXISTS (SELECT 1 FROM app.authoring_version_refs ar WHERE ar.blob_address = b.address)
         AND NOT EXISTS (SELECT 1 FROM app.authoring_versions av WHERE av.content_ref = b.address)`,
      [ref.__loomContent]
    );
  }
}

/** Bounds of the memory tier while a durable backend is attached. */
export interface MemoryTierBounds {
  /** At most this many blobs in memory (default 10 000). */
  maxEntries?: number;
  /** At most this many bytes in memory (default 64 MiB); a larger blob is never cached. */
  maxBytes?: number;
}

const DEFAULT_MAX_ENTRIES = 10_000;

function positiveInteger(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new RangeError(`TieredContentStore: ${name} must be a positive integer (got ${value})`);
  return value;
}
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Memory in front of an OPTIONAL durable backend. Unit tests and the offline harness run with
 * nothing attached (the sandbox and `ensureScript` share one in-memory store exactly as before,
 * and memory is then the store itself: it never evicts); the server attaches Postgres at boot,
 * after the migration, so a script or an artifact written by one process is readable by the next.
 * Reads fill the memory tier; writes go through, durable first.
 *
 * With a durable backend attached the memory tier is a CACHE: a least-recently-used map bounded
 * by entry count and bytes (O(1) per access: a `Map`'s insertion order is the recency order —
 * a hit is deleted and re-inserted at the end, eviction takes from the front).
 */
export class TieredContentStore implements ContentStore {
  private durable: ContentStore | undefined;
  private memory = new Map<string, Uint8Array>();
  private bytes = 0;
  private readonly maxEntries: number;
  private readonly maxBytes: number;

  constructor(bounds: MemoryTierBounds = {}) {
    this.maxEntries = positiveInteger("maxEntries", bounds.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.maxBytes = positiveInteger("maxBytes", bounds.maxBytes ?? DEFAULT_MAX_BYTES);
  }

  attach(durable: ContentStore): void {
    this.durable = durable;
    this.evict();
  }
  detach(): void {
    this.durable = undefined;
  }
  /** Tests only: forget the memory tier, so the next read goes to the durable backend. */
  clearMemory(): void {
    this.memory.clear();
    this.bytes = 0;
  }
  /** The memory tier's current size (tests and diagnostics). */
  memoryStats(): { entries: number; bytes: number } {
    return { entries: this.memory.size, bytes: this.bytes };
  }

  async put(bytes: Uint8Array): Promise<ContentRef> {
    // Durable FIRST: if it throws, memory stays untouched, so a blob is never served
    // from memory as though it had been persisted (a crash would then lose it silently).
    const ref =
      this.durable !== undefined
        ? await this.durable.put(bytes)
        : { __loomContent: contentAddress(bytes), size: bytes.length };
    this.remember(ref.__loomContent, bytes);
    return ref;
  }

  async get(ref: ContentRef): Promise<Uint8Array | null> {
    const hit = this.memory.get(ref.__loomContent);
    if (hit !== undefined) {
      this.promote(ref.__loomContent, hit);
      return hit;
    }
    const cold = await this.durable?.get(ref);
    if (cold === undefined || cold === null) return null;
    this.remember(ref.__loomContent, cold);
    return cold;
  }

  async delete(ref: ContentRef): Promise<void> {
    this.forget(ref.__loomContent);
    await this.durable?.delete(ref);
  }

  private promote(address: string, bytes: Uint8Array): void {
    this.memory.delete(address);
    this.memory.set(address, bytes);
  }

  private remember(address: string, bytes: Uint8Array): void {
    const cached = this.durable !== undefined;
    // A cache never holds a blob larger than its whole budget (the durable tier has it).
    if (cached && bytes.length > this.maxBytes) {
      this.forget(address);
      return;
    }
    if (this.memory.has(address)) {
      this.promote(address, this.memory.get(address) as Uint8Array);
      return;
    }
    this.memory.set(address, bytes);
    this.bytes += bytes.length;
    this.evict();
  }

  /** Drop a cached copy (the durable tier deleted it elsewhere, e.g. dashboard retention). */
  forgetCached(address: string): void {
    this.forget(address);
  }

  private forget(address: string): void {
    const held = this.memory.get(address);
    if (held === undefined) return;
    this.memory.delete(address);
    this.bytes -= held.length;
  }

  /** Least recently used first out, while over either bound — only when memory is a cache. */
  private evict(): void {
    if (this.durable === undefined) return;
    while (this.memory.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.memory.keys().next().value as string;
      this.forget(oldest);
    }
  }
}

import type { Experience, Operation } from "@loomwork/ui-core";
import { UserFacingError } from "../errors";
import {
  type AuthoringVersionSummary,
  type PreparedVersion,
  authoringAncestry,
  discardPrepared,
  getAuthoringVersion,
  insertAuthoringVersion,
  listAuthoringVersions,
  prepareAuthoringVersion,
} from "../store/authoringVersions";
import {
  type LineageRecord,
  type NewLineage,
  type OperationRecord,
  appendOperation,
  getLineage,
  insertLineage,
  listLineages,
  listOperations,
  lockLineage,
  setHead,
} from "../store/blueprintLineage";
import { appDb } from "../store/db";
import { experienceBlobs } from "../store/experiences";

// ── The storage seam of the authoring service ────────────────────────────────
// `services/authoringBlueprints.ts` is pure logic over this interface; `PgAuthoringStore` is the
// real implementation (the tiered content store + the `app.authoring_*` and lineage tables) and
// `authoringStore.test-support.ts` an in-memory twin for unit tests. Every WRITE is one `land`
// call: the versions, their operations and the head move commit together or not at all.

export interface LandStep {
  /** A sealed Experience (`versionHash` set). */
  experience: Experience;
  /** Present ⇒ append this operation to the lineage's log with `experience` as its result. */
  op?: { baseVersion: string; op: Operation; author: string };
}

export interface LandInput {
  /** Create the lineage row in the same transaction (its genesis must be a stored or landed version). */
  newLineage?: NewLineage;
  lineageId: string;
  /** Head compare-and-set for an existing lineage: refuse (409) unless the head is still this. */
  expectHead?: string;
  steps: LandStep[];
  /** The head after landing (omit to leave it). */
  head?: string;
}

export interface LandResult {
  lineage: LineageRecord;
  ops: OperationRecord[];
}

export interface AuthoringStore {
  getVersion(versionHash: string): Promise<Experience | undefined>;
  listVersions(lineageId: string): Promise<AuthoringVersionSummary[]>;
  /** `versionHash` and every ancestor, as hash -> parents. */
  ancestry(versionHash: string): Promise<Map<string, string[]>>;
  getLineage(id: string): Promise<LineageRecord | undefined>;
  listLineages(ownerId: string): Promise<LineageRecord[]>;
  listOperations(lineageId: string, uptoSeq?: number): Promise<OperationRecord[]>;
  /** Whether the content store holds `address` (a QuickJS script a provider names). */
  hasBlob(address: string): Promise<boolean>;
  land(input: LandInput): Promise<LandResult>;
}

export const STALE_HEAD_MESSAGE = "head has moved — reload before editing";

export class PgAuthoringStore implements AuthoringStore {
  getVersion = getAuthoringVersion;
  listVersions = listAuthoringVersions;
  ancestry = authoringAncestry;
  getLineage = (id: string) => getLineage(id);
  listLineages = listLineages;
  listOperations = listOperations;

  async hasBlob(address: string): Promise<boolean> {
    return (await experienceBlobs.get({ __loomContent: address })) !== null;
  }

  async land(input: LandInput): Promise<LandResult> {
    // Bytes first, outside the transaction (the tiered store writes through its own pool); the
    // rows and their references commit together below, and a failure deletes the bytes again
    // (reference-aware: a blob something else still names stays).
    const prepared: PreparedVersion[] = [];
    for (const s of input.steps) prepared.push(await prepareAuthoringVersion(s.experience));
    const client = await appDb.connect();
    try {
      await client.query("BEGIN");
      let lineage: LineageRecord | undefined;
      // Versions first: a lineage's genesis may be one of them.
      for (const p of prepared) await insertAuthoringVersion(client, p);
      if (input.newLineage !== undefined) lineage = await insertLineage(client, input.newLineage);
      else {
        // The lock serialises every writer of this lineage: the compare-and-set below and the
        // `max(seq) + 1` in appendOperation are race-free for its holder.
        lineage = await lockLineage(client, input.lineageId);
        if (lineage === undefined)
          throw new UserFacingError(`blueprint "${input.lineageId}" not found`, 404);
        if (input.expectHead !== undefined && lineage.headVersion !== input.expectHead)
          throw new UserFacingError(STALE_HEAD_MESSAGE, 409);
      }
      const ops: OperationRecord[] = [];
      for (const [i, s] of input.steps.entries()) {
        if (s.op === undefined) continue;
        ops.push(
          await appendOperation(client, {
            blueprintId: input.lineageId,
            baseVersion: s.op.baseVersion,
            resultVersion: (prepared[i] as PreparedVersion).experience.versionHash,
            op: s.op.op,
            author: s.op.author,
          })
        );
      }
      if (input.head !== undefined && input.head !== lineage.headVersion) {
        await setHead(client, input.lineageId, input.head);
        lineage = (await getLineage(input.lineageId, client)) as LineageRecord;
      }
      await client.query("COMMIT");
      return { lineage, ops };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      await discardPrepared(prepared);
      throw err;
    } finally {
      client.release();
    }
  }
}

import { contentAddress } from "@loomwork/plugin-content";
import type { Experience } from "@loomwork/ui-core";
import { UserFacingError } from "../errors";
import type { AuthoringVersionSummary } from "../store/authoringVersions";
import type { LineageRecord, OperationRecord } from "../store/blueprintLineage";
import {
  type AuthoringStore,
  type LandInput,
  type LandResult,
  STALE_HEAD_MESSAGE,
} from "./authoringStore";

/**
 * An in-memory `AuthoringStore` for unit tests of the service logic. `land` is all-or-nothing, as
 * the Postgres one is: it validates against copies and publishes only when every step succeeded.
 */
export class InMemoryAuthoringStore implements AuthoringStore {
  readonly versions = new Map<string, Experience>();
  readonly lineages = new Map<string, LineageRecord>();
  readonly ops = new Map<string, OperationRecord[]>();
  readonly blobs = new Set<string>();
  private tick = 0;

  /** Put a QuickJS script in the "content store"; returns its address. */
  addScript(source: string): string {
    const address = contentAddress(new TextEncoder().encode(source));
    this.blobs.add(address);
    return address;
  }

  async getVersion(h: string) {
    return this.versions.get(h);
  }

  async listVersions(lineageId: string): Promise<AuthoringVersionSummary[]> {
    return [...this.versions.values()]
      .filter((v) => v.experienceId === lineageId)
      .map((v, i) => ({
        versionHash: v.versionHash,
        lineageId: v.experienceId,
        parents: v.parents,
        author: v.meta.author,
        sourceKind: v.meta.sourceKind,
        createdAt: new Date(1_700_000_000_000 + i).toISOString(),
      }));
  }

  async ancestry(h: string): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    const stack = [h];
    for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
      const v = this.versions.get(top);
      if (v === undefined || out.has(top)) continue;
      out.set(top, v.parents);
      stack.push(...v.parents);
    }
    return out;
  }

  async getLineage(id: string) {
    return this.lineages.get(id);
  }
  async listLineages(ownerId: string) {
    return [...this.lineages.values()].filter((l) => l.ownerId === ownerId);
  }
  async listOperations(id: string, upto?: number) {
    return (this.ops.get(id) ?? []).filter((o) => upto === undefined || o.seq <= upto);
  }
  async hasBlob(address: string) {
    return this.blobs.has(address);
  }

  async land(input: LandInput): Promise<LandResult> {
    const stamp = () => new Date(1_700_000_000_000 + this.tick++).toISOString();
    const newVersions = new Map(this.versions);
    for (const s of input.steps) {
      if (s.experience.versionHash === "") throw new Error("land: an unsealed version");
      newVersions.set(s.experience.versionHash, s.experience);
    }
    let lineage: LineageRecord;
    if (input.newLineage !== undefined) {
      if (this.lineages.has(input.newLineage.id)) throw new Error("duplicate lineage");
      if (!newVersions.has(input.newLineage.genesisVersion)) throw new Error("genesis not stored");
      const { forkedFrom, ...rest } = input.newLineage;
      lineage = {
        ...rest,
        ...(forkedFrom !== undefined && { forkedFrom }),
        headVersion: input.newLineage.genesisVersion,
        createdAt: stamp(),
        updatedAt: stamp(),
      };
    } else {
      const cur = this.lineages.get(input.lineageId);
      if (cur === undefined)
        throw new UserFacingError(`blueprint "${input.lineageId}" not found`, 404);
      if (input.expectHead !== undefined && cur.headVersion !== input.expectHead)
        throw new UserFacingError(STALE_HEAD_MESSAGE, 409);
      lineage = { ...cur };
    }
    const log = [...(this.ops.get(input.lineageId) ?? [])];
    const added: OperationRecord[] = [];
    for (const s of input.steps) {
      if (s.op === undefined) continue;
      const rec: OperationRecord = {
        id: `op_${input.lineageId}_${log.length}`,
        blueprintId: input.lineageId,
        seq: log.length,
        baseVersion: s.op.baseVersion,
        resultVersion: s.experience.versionHash,
        op: s.op.op,
        author: s.op.author,
        createdAt: stamp(),
      };
      log.push(rec);
      added.push(rec);
    }
    if (input.head !== undefined) {
      lineage.headVersion = input.head;
      lineage.updatedAt = stamp();
    }
    // Publish.
    for (const [h, v] of newVersions) this.versions.set(h, v);
    this.lineages.set(lineage.id, lineage);
    this.ops.set(input.lineageId, log);
    return { lineage, ops: added };
  }
}

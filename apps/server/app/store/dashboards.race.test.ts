import { beforeEach, describe, expect, it, vi } from "vitest";

// Retention races, DB-free: a write or a delete that loses a race to the other answers a
// user-facing status (404 / 409), never a 500 — and a failed write collects the version it put.

const q = vi.fn();
const client = { query: vi.fn(), release: vi.fn() };
vi.mock("./db", () => ({
  appDb: { query: (...a: unknown[]) => q(...a), connect: async () => client },
  newId: () => "id_1",
}));
vi.mock("./experiences", () => ({
  putVersion: vi.fn(),
  collectIfOrphan: vi.fn(async () => {}),
  collectUnreferenced: vi.fn(async () => []),
  experienceBlobs: { forgetCached: vi.fn() },
}));

import { deleteDashboard, saveCheckpoint } from "./dashboards";
import { collectIfOrphan, collectUnreferenced, putVersion } from "./experiences";

const fk = () => Object.assign(new Error("violates foreign key constraint"), { code: "23503" });
const write = () =>
  saveCheckpoint({
    dashboardId: "dash_1",
    kind: "prompt",
    label: "l",
    layout: { blueprintId: "dash_1", title: "t", components: [] },
    manifest: { nodes: [] },
    experience: {} as never,
    expectedHeadId: "ck_0",
  });

beforeEach(() => {
  q.mockReset();
  client.query.mockReset();
  vi.mocked(putVersion).mockReset();
  vi.mocked(collectIfOrphan).mockClear();
  vi.mocked(collectUnreferenced).mockReset();
});

describe("saveCheckpoint racing its dashboard's deletion", () => {
  it("a foreign-key failure while recording the version, with the dashboard gone, is 404", async () => {
    vi.mocked(putVersion).mockRejectedValue(fk());
    q.mockResolvedValue({ rows: [], rowCount: 0 }); // dashboardExists → false
    await expect(write()).rejects.toMatchObject({ status: 404, message: "dashboard not found" });
  });

  it("the same failure with the dashboard still there surfaces unchanged", async () => {
    const err = fk();
    vi.mocked(putVersion).mockRejectedValue(err);
    q.mockResolvedValue({ rows: [{}], rowCount: 1 });
    await expect(write()).rejects.toBe(err);
  });

  it("a checkpoint that does not commit (dashboard deleted meanwhile) collects the version it put", async () => {
    vi.mocked(putVersion).mockResolvedValue({
      versionHash: "sha256:v",
      ref: { __loomContent: "a" },
    } as never);
    client.query.mockImplementation(async (sql: string) =>
      /FOR UPDATE/.test(sql) ? { rows: [] } : { rows: [] }
    );
    await expect(write()).rejects.toMatchObject({ status: 404 });
    expect(collectIfOrphan).toHaveBeenCalledWith("sha256:v");
  });
});

describe("deleteDashboard racing a fork's reference", () => {
  it("retries once on a foreign-key failure and succeeds", async () => {
    client.query.mockResolvedValue({ rows: [] });
    vi.mocked(collectUnreferenced).mockRejectedValueOnce(fk()).mockResolvedValueOnce([]);
    await expect(deleteDashboard("dash_1")).resolves.toBeUndefined();
    expect(collectUnreferenced).toHaveBeenCalledTimes(2);
  });

  it("answers 409 when the retry loses the race too — never a 500", async () => {
    client.query.mockResolvedValue({ rows: [] });
    vi.mocked(collectUnreferenced).mockRejectedValue(fk());
    await expect(deleteDashboard("dash_1")).rejects.toMatchObject({ status: 409 });
    expect(collectUnreferenced).toHaveBeenCalledTimes(2);
  });
});

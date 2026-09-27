import { afterEach, describe, expect, it } from "vitest";
import { scripts } from "../wiring";
import { attachDurableContent } from "./durableContent";
import { experienceBlobs } from "./experiences";

describe("attachDurableContent — every process that reads checkpoints attaches the same stores", () => {
  afterEach(() => {
    scripts.detach();
    experienceBlobs.detach();
  });

  it("puts reshape scripts AND sealed Experiences through Postgres", async () => {
    const inserts: unknown[][] = [];
    const db = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.startsWith("INSERT INTO app.content_blobs")) inserts.push(params ?? []);
        return { rows: [], rowCount: 1 };
      },
    };
    attachDurableContent(db as never);
    await scripts.put(new TextEncoder().encode("script"));
    await experienceBlobs.put(new TextEncoder().encode("artifact"));
    expect(inserts).toHaveLength(2);
  });
});

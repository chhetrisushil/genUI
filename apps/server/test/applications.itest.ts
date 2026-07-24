import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createApplication,
  getApplication,
  getApplicationBySlug,
  getApplicationStyleForPage,
  listApplications,
  setNav,
  setStyle,
} from "../app/store/applications";
import { createDashboard, listPages } from "../app/store/dashboards";
import {
  ensurePublishedLink,
  getPublishedLink,
  getPublishedLinkByDashboard,
  revokePublishedLink,
} from "../app/store/published-links";
import { migrateLoomDb } from "./db";

// Direct store integration for the developer-console schema (applications, page
// membership, public links) against the real loom+app tables. alice is a seeded owner.

let pool: Pool;
const uniq = Date.now();

beforeAll(async () => {
  pool = await migrateLoomDb();
});
afterAll(async () => {
  await pool?.end();
});

describe("applications store", () => {
  it("creates, reads (by id + slug), and lists applications with an empty nav", async () => {
    const slug = `acme-${uniq}`;
    const id = await createApplication({ ownerId: "alice", name: "Acme Console", slug });

    const app = await getApplication(id);
    expect(app?.name).toBe("Acme Console");
    expect(app?.ownerId).toBe("alice");
    expect(app?.nav).toEqual([]);

    expect((await getApplicationBySlug(slug))?.id).toBe(id);
    expect((await listApplications("alice")).some((a) => a.id === id)).toBe(true);
  });

  it("groups pages by application and arranges navigation", async () => {
    const id = await createApplication({ ownerId: "alice", name: "Nav App", slug: `nav-${uniq}` });
    const pageId = await createDashboard({
      ownerId: "alice",
      title: "Overview page",
      applicationId: id,
    });

    expect((await listPages(id)).map((p) => p.id)).toContain(pageId);

    await setNav(id, [{ dashboardId: pageId, label: "Overview" }]);
    expect((await getApplication(id))?.nav).toEqual([{ dashboardId: pageId, label: "Overview" }]);
  });

  it("stores and reads an application's brand style guide", async () => {
    const id = await createApplication({ ownerId: "alice", name: "Brand", slug: `brand-${uniq}` });
    expect((await getApplication(id))?.style).toEqual({}); // empty by default

    await setStyle(id, { tokens: { accent: "#e11d48" }, guide: "Lead with the number." });
    const app = await getApplication(id);
    expect(app?.style.tokens).toEqual({ accent: "#e11d48" });
    expect(app?.style.guide).toBe("Lead with the number.");
    expect(await getApplicationStyleForPage(id)).toEqual({ accent: "#e11d48" });
  });
});

describe("published-links store", () => {
  it("mints an idempotent public link, resolves it, and revokes it", async () => {
    const dashId = await createDashboard({ ownerId: "alice", title: "Public page" });

    const token = await ensurePublishedLink({ dashboardId: dashId, publisherId: "alice" });
    expect(token).toBeTruthy();
    // Idempotent: re-ensuring returns the SAME token (keeps external URLs stable).
    expect(await ensurePublishedLink({ dashboardId: dashId, publisherId: "alice" })).toBe(token);

    const link = await getPublishedLink(token);
    expect(link).toEqual({ token, dashboardId: dashId, publisherId: "alice" });
    expect((await getPublishedLinkByDashboard(dashId))?.token).toBe(token);

    await revokePublishedLink(dashId);
    expect(await getPublishedLink(token)).toBeUndefined();

    // Re-publishing un-revokes the same token.
    expect(await ensurePublishedLink({ dashboardId: dashId, publisherId: "alice" })).toBe(token);
    expect((await getPublishedLink(token))?.dashboardId).toBe(dashId);
  });
});

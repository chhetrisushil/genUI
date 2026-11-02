import { afterEach, describe, expect, it, vi } from "vitest";
import { type InboxItem, type InboxPage, type PreviewPayload, client } from "../api.js";
import type { ApprovalInbox } from "./approval-inbox.js";
import "./approval-inbox.js";

const item = (n: number, over: Partial<InboxItem> = {}): InboxItem => ({
  approvalId: `appr_${n}`,
  lineageId: `bp_${n}`,
  lineageTitle: `Board ${n}`,
  versionHash: `sha256:${String(n).repeat(64)}`,
  creatorName: "Alice",
  createdAt: "2026-10-11T00:00:00Z",
  quorum: 2,
  votes: [],
  ...over,
});
const preview = (viewDigest: string | null = "v2:shown"): PreviewPayload => ({
  versionHash: "sha256:x",
  ...(viewDigest !== null && { viewDigest }),
  title: "Board",
  blueprint: null as never,
  inventory: { handles: [] },
  samples: {},
});
const tick = () => new Promise((r) => setTimeout(r, 0));
const mount = async (pages: InboxPage[]): Promise<{ el: ApprovalInbox; root: ShadowRoot }> => {
  const spy = vi.spyOn(client, "pendingApprovals");
  for (const p of pages) spy.mockResolvedValueOnce(p);
  const el = document.createElement("approval-inbox") as ApprovalInbox;
  el.pageSize = 2;
  document.body.append(el);
  await el.updateComplete;
  await tick();
  await el.updateComplete;
  return { el, root: el.shadowRoot as ShadowRoot };
};
const btn = (root: ShadowRoot, label: string): HTMLButtonElement => {
  const b = [...root.querySelectorAll("button")].find((x) => x.textContent?.trim() === label);
  if (!b) throw new Error(`no button ${label}`);
  return b;
};

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("approval-inbox", () => {
  it("lists the awaiting approvals with title, creator and tally; empty says so", async () => {
    const { root } = await mount([{ items: [item(1), item(2)] }]);
    expect(root.textContent).toContain("Board 1");
    expect(root.textContent).toContain("from Alice");
    expect(root.textContent).toContain("0 of 2 approvals");
    document.body.replaceChildren();
    const empty = await mount([{ items: [] }]);
    expect(empty.root.textContent).toContain("Nothing is waiting for your approval.");
  });

  it("pages with the cursor the server returned", async () => {
    const { root, el } = await mount([
      { items: [item(1), item(2)], next: "CUR" },
      { items: [item(3)] },
    ]);
    const spy = vi.mocked(client.pendingApprovals);
    btn(root, "Load more").click();
    await tick();
    await el.updateComplete;
    expect(spy).toHaveBeenLastCalledWith({ limit: 2, after: "CUR" });
    expect(root.textContent).toContain("Board 3");
    expect(
      [...root.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Load more")
    ).toBe(false);
  });

  it("opening an item loads the approver-scoped preview and offers approve / reject", async () => {
    const prev = vi.spyOn(client, "approvalPreview").mockResolvedValue(preview());
    const { root, el } = await mount([{ items: [item(1)] }]);
    expect(root.querySelector("preview-canvas")).toBeNull();
    (root.querySelector(".item") as HTMLElement).click();
    await tick();
    await el.updateComplete;
    expect(prev).toHaveBeenCalledWith("appr_1");
    expect(root.querySelector("preview-canvas")).not.toBeNull();
    expect(btn(root, "approve")).toBeTruthy();
    expect(btn(root, "reject")).toBeTruthy();
  });

  it("approve / reject call the vote route and the item leaves the list", async () => {
    vi.spyOn(client, "approvalPreview").mockResolvedValue(preview());
    const vote = vi.spyOn(client, "vote").mockResolvedValue({ status: "approved", votes: [] });
    const { root, el } = await mount([{ items: [item(1), item(2)] }]);
    (root.querySelector(".item") as HTMLElement).click();
    await tick();
    await el.updateComplete;
    btn(root, "reject").click();
    await tick();
    await el.updateComplete;
    // What the approver was shown: the digest of the preview on screen rides the vote.
    expect(vote).toHaveBeenCalledWith("appr_1", "reject", "v2:shown");
    expect(root.textContent).not.toContain("Board 1");
    expect(root.textContent).toContain("Board 2");
  });

  it("offers no vote on a preview that carries no digest (nothing to bind the vote to)", async () => {
    vi.spyOn(client, "approvalPreview").mockResolvedValue(preview(null));
    const vote = vi.spyOn(client, "vote").mockResolvedValue({ status: "approved", votes: [] });
    const { root, el } = await mount([{ items: [item(1)] }]);
    (root.querySelector(".item") as HTMLElement).click();
    await tick();
    await el.updateComplete;
    expect(btn(root, "approve").disabled).toBe(true);
    btn(root, "approve").click();
    await tick();
    expect(vote).not.toHaveBeenCalled();
  });

  it("a 409 (stale view) re-draws the preview so the next vote is on the current one", async () => {
    const prev = vi
      .spyOn(client, "approvalPreview")
      .mockResolvedValueOnce(preview("v2:old"))
      .mockResolvedValueOnce(preview("v2:new"));
    const { AuthoringApiError } = await import("../api.js");
    const vote = vi
      .spyOn(client, "vote")
      .mockRejectedValueOnce(new AuthoringApiError("what you reviewed has changed", 409))
      .mockResolvedValue({ status: "pending", votes: [] });
    const { root, el } = await mount([{ items: [item(1)] }]);
    (root.querySelector(".item") as HTMLElement).click();
    await tick();
    await el.updateComplete;
    btn(root, "approve").click();
    await tick();
    await tick();
    await el.updateComplete;
    expect(prev).toHaveBeenCalledTimes(2);
    expect(root.textContent).toContain("what you reviewed has changed");
    btn(root, "approve").click();
    await tick();
    expect(vote).toHaveBeenLastCalledWith("appr_1", "approve", "v2:new");
  });

  it("a refused vote keeps the item and shows the error", async () => {
    vi.spyOn(client, "approvalPreview").mockResolvedValue(preview());
    vi.spyOn(client, "vote").mockRejectedValue(new Error("approval not found"));
    const { root, el } = await mount([{ items: [item(1)] }]);
    (root.querySelector(".item") as HTMLElement).click();
    await tick();
    await el.updateComplete;
    btn(root, "approve").click();
    await tick();
    await el.updateComplete;
    expect(root.textContent).toContain("approval not found");
    expect(root.textContent).toContain("Board 1");
  });
});

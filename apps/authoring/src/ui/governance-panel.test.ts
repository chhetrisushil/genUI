import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type GovernanceView, type StoredReport, type UserInfo, client } from "../api.js";
import type { GovernancePanel } from "./governance-panel.js";
import "./governance-panel.js";

const HEAD = `sha256:${"a".repeat(64)}`;
const users: UserInfo[] = [
  { id: "alice", name: "Alice" },
  { id: "bob", name: "Bob" },
  { id: "carol", name: "Carol" },
];
const report = (verdict: "pass" | "fail" = "pass"): StoredReport => ({
  reportHash: "r_1",
  blueprintId: "bp_1",
  versionHash: HEAD,
  verdict,
  checks: [
    { id: "pin-freshness", title: "Tool pins are fresh", status: "pass", detail: "all current" },
    { id: "binding", title: "Binding completeness", status: "warn", detail: "1 unbound widget" },
  ],
  warnings: 1,
  createdBy: "alice",
  createdAt: "2026-10-11T00:00:00Z",
});
const approval = (
  over: Partial<GovernanceView["approvals"][number]> = {}
): GovernanceView["approvals"][number] => ({
  id: "appr_1",
  blueprintId: "bp_1",
  versionHash: HEAD,
  reportHash: "r_1",
  status: "pending",
  requiredQuorum: 1,
  approvers: ["bob"],
  executionId: "approval-appr_1",
  createdBy: "alice",
  createdAt: "2026-10-11T00:00:00Z",
  votes: [],
  viewDigest: "v2:row",
  ...over,
});
const view = (over: Partial<GovernanceView> = {}): GovernanceView => ({
  approvals: [],
  promotions: [],
  headForeign: false,
  ...over,
});

const tick = () => new Promise((r) => setTimeout(r, 0));
const mount = async (
  currentUser: string,
  v: GovernanceView,
  opts: { headForeign?: boolean; selfApprovalAllowed?: boolean } = {}
): Promise<{ panel: GovernancePanel; root: ShadowRoot }> => {
  vi.spyOn(client, "governance").mockResolvedValue(v);
  const panel = document.createElement("governance-panel") as GovernancePanel;
  panel.users = users;
  panel.currentUser = currentUser;
  panel.headVersion = HEAD;
  panel.headForeign = opts.headForeign ?? false;
  panel.selfApprovalAllowed = opts.selfApprovalAllowed ?? false;
  panel.blueprintId = "bp_1";
  document.body.append(panel);
  await panel.updateComplete;
  await tick();
  await panel.updateComplete;
  return { panel, root: panel.shadowRoot as ShadowRoot };
};
const buttons = (root: ShadowRoot): string[] =>
  [...root.querySelectorAll("button")].map((b) => (b.textContent ?? "").trim());
const find = (root: ShadowRoot, label: string | RegExp): HTMLButtonElement => {
  const b = [...root.querySelectorAll("button")].find((x) =>
    typeof label === "string" ? x.textContent?.trim() === label : label.test(x.textContent ?? "")
  );
  if (!b) throw new Error(`no button ${label}; have ${buttons(root).join(" | ")}`);
  return b;
};

beforeEach(() => {
  vi.spyOn(client, "presubmit").mockResolvedValue(report());
});
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("governance-panel: who is offered a vote (two-person rule)", () => {
  const pending = view({ approvals: [approval()] });

  it("the approver who is not the creator sees approve / reject", async () => {
    const { root } = await mount("bob", pending);
    expect(buttons(root)).toEqual(expect.arrayContaining(["approve", "reject"]));
  });

  it("the CREATOR sees no vote button, even when listed as an approver", async () => {
    const own = view({ approvals: [approval({ approvers: ["alice", "bob"] })] });
    const { root } = await mount("alice", own);
    expect(buttons(root)).not.toContain("approve");
    expect(buttons(root)).not.toContain("reject");
  });

  it("a non-approver sees no vote button, and neither does an approver who already voted", async () => {
    const { root } = await mount("carol", pending);
    expect(buttons(root)).not.toContain("approve");
    document.body.replaceChildren();
    const voted = view({
      approvals: [
        approval({
          votes: [
            {
              id: "v1",
              approvalId: "appr_1",
              approver: "bob",
              decision: "approve",
              createdAt: "2026-10-11T00:00:00Z",
            },
          ],
        }),
      ],
    });
    const again = await mount("bob", voted);
    expect(buttons(again.root)).not.toContain("approve");
  });

  it("an approval with NO listed approver offers nobody a vote; a superseded one none either", async () => {
    const nobody = await mount("bob", view({ approvals: [approval({ approvers: [] })] }));
    expect(buttons(nobody.root)).not.toContain("approve");
    document.body.replaceChildren();
    const sup = await mount("bob", view({ approvals: [approval({ status: "superseded" })] }));
    expect(buttons(sup.root)).not.toContain("approve");
    expect(sup.root.textContent).toContain("superseded");
  });

  it("voting calls the vote route with the decision", async () => {
    const vote = vi.spyOn(client, "vote").mockResolvedValue({ status: "approved", votes: [] });
    const { root } = await mount("bob", pending);
    find(root, "approve").click();
    await tick();
    // The digest the row was served with rides the vote (ADR 0117).
    expect(vote).toHaveBeenCalledWith("appr_1", "approve", "v2:row");
  });

  it("a pending approval served without a digest offers no vote", async () => {
    const { root } = await mount(
      "bob",
      view({ approvals: [approval({ viewDigest: undefined as never })] })
    );
    expect(find(root, "approve").disabled).toBe(true);
  });
});

describe("governance-panel: the self-approval policy flag", () => {
  const own = view({ approvals: [approval({ approvers: ["alice", "bob"] })] });

  it("opt-out: the creator is shown a vote button exactly when the server would accept the vote", async () => {
    const on = await mount("alice", own, { selfApprovalAllowed: true });
    expect(buttons(on.root)).toEqual(expect.arrayContaining(["approve", "reject"]));
    document.body.replaceChildren();
    // not a listed approver: the server's mayVote refuses, so no button even in opt-out mode
    const unlisted = await mount("alice", view({ approvals: [approval()] }), {
      selfApprovalAllowed: true,
    });
    expect(buttons(unlisted.root)).not.toContain("approve");
    document.body.replaceChildren();
    // an empty approver list is open to any signed-in user in opt-out mode, and to nobody otherwise
    const open = view({ approvals: [approval({ approvers: [] })] });
    const anyone = await mount("carol", open, { selfApprovalAllowed: true });
    expect(buttons(anyone.root)).toContain("approve");
  });

  it("default policy: the creator still sees no vote button", async () => {
    const { root } = await mount("alice", own, { selfApprovalAllowed: false });
    expect(buttons(root)).not.toContain("approve");
  });
});

describe("governance-panel: refresh", () => {
  it("re-reads the approvals (an approver votes from outside this page)", async () => {
    const { root, panel } = await mount("alice", view({ approvals: [approval()] }));
    expect(root.textContent).toContain("pending");
    const g = vi
      .spyOn(client, "governance")
      .mockResolvedValue(view({ approvals: [approval({ status: "approved" })] }));
    find(root, /refresh/).click();
    await tick();
    await panel.updateComplete;
    expect(g).toHaveBeenCalledWith("bp_1");
    expect(root.textContent).toContain("approved");
    expect(buttons(root).some((b) => /Promote to production/.test(b))).toBe(true);
  });
});

describe("governance-panel: asking for approval", () => {
  const withHeadReport = view({ headReport: report() });

  it("shows the SERVER's checks, titles and details, as the report returned them", async () => {
    const { root } = await mount("alice", withHeadReport);
    expect(root.textContent).toContain("Tool pins are fresh");
    expect(root.textContent).toContain("1 unbound widget");
    expect(root.textContent).toContain("PASS");
  });

  it("the asker is not offered as an approver, and Submit waits for one other person", async () => {
    const submit = vi.spyOn(client, "submitApproval").mockResolvedValue({
      ok: true,
      report: report(),
      approval: approval(),
    });
    const { root } = await mount("alice", withHeadReport);
    const names = [...root.querySelectorAll("label.sub")].map((l) => (l.textContent ?? "").trim());
    expect(names).toEqual(expect.arrayContaining(["Bob", "Carol"]));
    expect(names).not.toContain("Alice");
    const send = find(root, /Submit for approval/);
    expect(send.disabled).toBe(true);
    expect(root.textContent).toContain("at least one approver other than yourself");

    const bob = [...root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')][0];
    bob?.click();
    await (root.host as GovernancePanel).updateComplete;
    expect(find(root, /Submit for approval/).disabled).toBe(false);
    find(root, /Submit for approval/).click();
    await tick();
    expect(submit).toHaveBeenCalledWith("bp_1", {
      versionHash: HEAD,
      quorum: 1,
      approvers: ["bob"],
    });
  });

  it("a quorum above the approvers named is clamped to what can be reached", async () => {
    const submit = vi.spyOn(client, "submitApproval").mockResolvedValue({
      ok: true,
      report: report(),
    });
    const { root, panel } = await mount("alice", withHeadReport);
    (
      root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[0] as HTMLInputElement
    ).click();
    await panel.updateComplete;
    const q = root.querySelector('input[type="number"]') as HTMLInputElement;
    q.value = "9";
    q.dispatchEvent(new Event("input"));
    await panel.updateComplete;
    find(root, /Submit for approval/).click();
    await tick();
    expect(submit).toHaveBeenCalledWith("bp_1", expect.objectContaining({ quorum: 1 }));
  });

  it("a failing report offers no submit; a foreign head offers none and says why", async () => {
    const failing = view({ headReport: { ...report("fail") } });
    const f = await mount("alice", failing);
    expect(buttons(f.root).some((b) => /Submit for approval/.test(b))).toBe(false);
    document.body.replaceChildren();
    const foreign = await mount("alice", withHeadReport, { headForeign: true });
    expect(buttons(foreign.root).some((b) => /Submit for approval/.test(b))).toBe(false);
    expect(foreign.root.textContent).toContain("belongs to another lineage");
  });
});

describe("governance-panel: promote, publish, rollback", () => {
  it("an approved version can be promoted; production shows the public link once published", async () => {
    const promote = vi.spyOn(client, "promote").mockResolvedValue({
      production: {} as never,
    });
    const approved = view({ approvals: [approval({ status: "approved" })] });
    const { root } = await mount("alice", approved);
    find(root, /Promote to production/).click();
    await tick();
    expect(promote).toHaveBeenCalledWith("bp_1", HEAD);

    document.body.replaceChildren();
    const live = view({
      approvals: [approval({ status: "approved" })],
      production: {
        id: "p1",
        blueprintId: "bp_1",
        versionHash: HEAD,
        reportHash: "r_1",
        approvalId: "appr_1",
        action: "promote",
        actor: "alice",
        createdAt: "2026-10-11T00:00:00Z",
      },
      publicToken: "tok123",
    });
    const l = await mount("alice", live);
    const link = l.root.querySelector("a.mono") as HTMLAnchorElement;
    expect(link.href).toContain("/a/tok123");
    expect(l.root.textContent).toContain("PRODUCTION");
  });

  it("without a public token, a promoted blueprint offers to publish one", async () => {
    const publish = vi.spyOn(client, "publish").mockResolvedValue({ token: "t" });
    const live = view({
      production: {
        id: "p1",
        blueprintId: "bp_1",
        versionHash: HEAD,
        reportHash: "r_1",
        approvalId: "appr_1",
        action: "promote",
        actor: "alice",
        createdAt: "2026-10-11T00:00:00Z",
      },
    });
    const { root } = await mount("alice", live);
    find(root, /Publish a public link/).click();
    await tick();
    expect(publish).toHaveBeenCalledWith("bp_1");
  });
});

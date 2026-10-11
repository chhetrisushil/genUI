import { orderKeyAfterAll } from "@genui/shared";
import type { Experience, ExperienceNode, Operation } from "./api.js";

// ── The authoring app's pure model (slice 6.2 / A5) ──────────────────────────
// Everything the panels decide that is not drawing: what a node is called, where it sits, which
// operation a gesture means, and who may vote. Pure and DOM-free so the unit tests can pin each
// one without mounting a panel. Browser-safe: types only from loom-ui's main entry (its runtime
// reaches node:crypto), the order-key mint from `@genui/shared`'s root barrel.

type Container = Extract<ExperienceNode, { kind: "container" }>;
type Semantic = Extract<ExperienceNode, { kind: "semantic" }>;

export const isContainer = (n: ExperienceNode): n is Container => n.kind === "container";
export const isSemantic = (n: ExperienceNode): n is Semantic => n.kind === "semantic";

/** Depth-first, parent before children (loom-ui's `walk`, without its server-side entry). */
export function walkNodes(
  root: ExperienceNode,
  visit: (n: ExperienceNode, parent: Container | null) => void
): void {
  const rec = (n: ExperienceNode, parent: Container | null): void => {
    visit(n, parent);
    if (isContainer(n)) for (const c of n.children) rec(c, n);
  };
  rec(root, null);
}

export function findNode(root: ExperienceNode, id: string): ExperienceNode | undefined {
  let found: ExperienceNode | undefined;
  walkNodes(root, (n) => {
    if (n.id === id) found = n;
  });
  return found;
}

export function containersOf(root: ExperienceNode): Container[] {
  const out: Container[] = [];
  walkNodes(root, (n) => {
    if (isContainer(n)) out.push(n);
  });
  return out;
}

/** What a node is called in the tree and the op panel: its label's text, else its type. */
export function nodeTitle(n: ExperienceNode): string {
  if (isSemantic(n)) return n.label?.fallback ?? n.type;
  return n.title?.fallback ?? n.direction;
}

/** The text an author edits for a node's title ("" when it has none). */
export function editableTitle(n: ExperienceNode): string {
  return (isSemantic(n) ? n.label?.fallback : n.title?.fallback) ?? "";
}

// ── Operations ───────────────────────────────────────────────────────────────

/** The widget types the palette offers (the five data widgets). */
export const WIDGET_TYPES = [
  "metric_card",
  "timeseries_chart",
  "bar_chart",
  "data_table",
  "status_card",
] as const;

/**
 * The operations an author's CLIENT may send: the server's allowlist (U10) minus `prompt`, which
 * refine mints server-side and the route refuses from a client. The op panel can only build these.
 */
export const CLIENT_OPS = [
  "insertNode",
  "removeNode",
  "moveNode",
  "setProps",
  "setLabel",
  "setTitle",
  "setPlacement",
  "bindProvider",
  "unbindProvider",
  "remapProvider",
  "removeProvider",
] as const satisfies readonly Operation["type"][];

export const isClientOp = (op: Operation): boolean =>
  (CLIENT_OPS as readonly string[]).includes(op.type);

/** A fresh node id (minted once, never reused). */
export const newNodeId = (): string => `n_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;

/** A bare string is the Experience's `key = text` spelling (spec 4.4). */
const textOf = (s: string): { key: string; fallback: string } => ({ key: s, fallback: s });

export function insertWidgetOp(
  parent: Container,
  type: string,
  title: string,
  id: string = newNodeId()
): Operation {
  const label = title.trim();
  return {
    type: "insertNode",
    parentId: parent.id,
    node: {
      id,
      order: orderKeyAfterAll(parent.children),
      kind: "semantic",
      span: 6,
      type,
      typeVersion: "1.0.0",
      ...(label !== "" && { label: textOf(label) }),
      props: {},
    },
  };
}

export function insertContainerOp(
  parent: Container,
  direction: "row" | "column" | "grid",
  id: string = newNodeId()
): Operation {
  return {
    type: "insertNode",
    parentId: parent.id,
    node: {
      id,
      order: orderKeyAfterAll(parent.children),
      kind: "container",
      direction,
      span: 12,
      children: [],
    },
  };
}

/** A title edit: a widget's title is its LABEL (`setLabel`), a container's its `title` (`setTitle`). Empty clears. */
export function setTitleOp(node: ExperienceNode, title: string): Operation {
  const text = title.trim();
  const value = text === "" ? null : textOf(text);
  return isSemantic(node)
    ? { type: "setLabel", nodeId: node.id, label: value }
    : { type: "setTitle", nodeId: node.id, title: value };
}

export const setSpanOp = (nodeId: string, span: number): Operation => ({
  type: "setPlacement",
  nodeId,
  span: Math.min(12, Math.max(1, Math.round(span))),
});

export const bindProviderOp = (nodeId: string, handle: string): Operation => ({
  type: "bindProvider",
  nodeId,
  handle,
  priority: "P1",
});

export const unbindProviderOp = (nodeId: string): Operation => ({ type: "unbindProvider", nodeId });

export const removeNodeOp = (nodeId: string): Operation => ({ type: "removeNode", nodeId });

export function moveNodeOp(nodeId: string, target: Container): Operation {
  return {
    type: "moveNode",
    nodeId,
    newParentId: target.id,
    newOrder: orderKeyAfterAll(target.children),
  };
}

/** A node can move under any container that is not itself or inside itself. */
export function moveTargets(root: ExperienceNode, node: ExperienceNode): Container[] {
  const inside = new Set<string>();
  walkNodes(node, (n) => inside.add(n.id));
  return containersOf(root).filter((c) => !inside.has(c.id));
}

// ── Governance ───────────────────────────────────────────────────────────────

interface VotableApproval {
  status: string;
  createdBy: string;
  approvers: readonly string[];
  votes: readonly { approver: string }[];
}

/**
 * Whether the vote buttons are shown to `user`: a pending approval they have not voted on, and the
 * server's `mayVote` rule (services/approvalPolicy.ts) says yes. By default that is a LISTED
 * approver who is not the one who asked for it (the two-person rule); under the
 * GENUI_ALLOW_SELF_APPROVAL opt-out (`selfApprovalAllowed`, read from `GET /api/authoring/policy`)
 * an empty list means any signed-in user and the creator may vote. The server refuses anyone else
 * with the same 404; this only keeps the UI from offering what cannot work.
 */
export function canVote(a: VotableApproval, user: string, selfApprovalAllowed = false): boolean {
  if (a.status !== "pending" || user === "" || a.votes.some((v) => v.approver === user))
    return false;
  if (selfApprovalAllowed) return a.approvers.length === 0 || a.approvers.includes(user);
  return a.approvers.includes(user) && user !== a.createdBy;
}

/** The people who may be named as approvers: everyone but the one asking. */
export const approverChoices = <U extends { id: string }>(users: readonly U[], me: string): U[] =>
  users.filter((u) => u.id !== me);

/** Approval needs at least one approver other than its creator (the default two-person rule). */
export const hasOtherApprover = (approvers: readonly string[], me: string): boolean =>
  approvers.some((a) => a !== me);

/** A quorum that can be reached: at least 1, at most the approvers named. */
export const clampQuorum = (quorum: number, approvers: number): number =>
  Math.max(1, Math.min(Math.round(quorum) || 1, Math.max(1, approvers)));

/** The experience's providers, for the "bind to an existing provider" picker. */
export const providerHandles = (exp: Experience): string[] => Object.keys(exp.providers).sort();

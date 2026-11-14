// apps/server/app/authoring/ops.ts
import { type ExperienceNode, type Operation, walk } from "@loomwork/ui-core";

// ── The author-op allowlist (6.2 / A4b, user ruling U10) ─────────────────────
// loom-ui's operation union is far wider than what an AUTHOR may send to
// `POST /api/authoring/blueprints/:id/op`. The route is a trusted author (it legitimately sends
// `remapProvider` and `prompt`, which a widget action may not), but three things stay refused:
//   - `declassify*`   the one op that lowers a data class: a trust boundary, never an author call;
//   - `bindProjection` a non-hydration projection binding: the host's projections are not an
//                      authoring concept;
//   - `setRole`        container roles are app-defined and the authoring app has none yet.
// The check is on the WIRE op (top level, every op nested in a `prompt`'s `materialized`, and every
// node an `insertNode` carries), so a refused capability cannot ride in through a wrapper.

export const AUTHOR_OPS = [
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
  "prompt",
] as const;

const ALLOWED: ReadonlySet<string> = new Set(AUTHOR_OPS);

/** The author-facing refusal. Carried to the client as a 422 `{ ok:false, code, error }`. */
export interface OpRefusal {
  code: "op-not-allowed" | "node-not-allowed";
  message: string;
}

/** Why a node carried by an `insertNode` is refused (the refused ops, spelled as node fields). */
function nodeRefusal(root: ExperienceNode): OpRefusal | undefined {
  let found: OpRefusal | undefined;
  walk(root, (n) => {
    if (found !== undefined) return;
    if (n.kind === "container") {
      if (n.role !== undefined)
        found = {
          code: "node-not-allowed",
          message: `node "${n.id}": a container role is not an authoring concept (setRole is refused)`,
        };
      else if (n.owner !== undefined)
        found = {
          code: "node-not-allowed",
          message: `node "${n.id}": container ownership is the planner's, not an author's`,
        };
    } else if (n.projection !== undefined) {
      found = {
        code: "node-not-allowed",
        message: `node "${n.id}": a projection binding is not an authoring concept (bindProjection is refused)`,
      };
    }
  });
  return found;
}

/**
 * The first reason an operation is not an author's to send, or undefined. `op` is the PARSED
 * loom-ui operation; the union is closed, so anything outside the list is refused by name.
 */
export function authorOpRefusal(op: Operation): OpRefusal | undefined {
  if (!ALLOWED.has(op.type))
    return {
      code: "op-not-allowed",
      message: `operation "${op.type}" is not permitted for authors (allowed: ${AUTHOR_OPS.join(", ")})`,
    };
  if (op.type === "insertNode") return nodeRefusal(op.node);
  if (op.type === "prompt") {
    // A `prompt` is a wrapper: its materialised ops are applied as one, so each is held to the list.
    for (const inner of op.materialized) {
      const refusal = authorOpRefusal(inner);
      if (refusal !== undefined) return refusal;
    }
  }
  return undefined;
}

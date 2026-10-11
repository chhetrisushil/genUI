import type { A2UIView } from "./a2ui.js";
import type { ViewKind } from "./view-types.js";

/**
 * User-registered components (the "bring your own component" catalogue). An owner
 * defines a component the agent may then compose with; it renders either
 * declaratively (an A2UI view tree, drawn by the Phase-2 interpreter) or via
 * custom code (run in the Phase-3a null-origin sandbox). Components are
 * OWNER-SCOPED — visible only in that owner's generations (see the server
 * per-owner registry).
 */

/** How a user component draws itself. */
export type UserComponentRender =
  /** An A2UI component tree bound to the data model — no code runs. */
  | { kind: "declarative"; view: A2UIView }
  /** A `(root, data, emit)` render body, executed in the sandboxed iframe. */
  | { kind: "code"; code: string };

/** The canonical shapes a data-bound component may consume (mirrors CanonicalDataShape). */
export type UserComponentDataShape = "" | "timeseries" | "table" | "metric" | "bars" | "status";

/** The authoring payload: everything needed to register a component. */
export interface UserComponentInput {
  /** Unique per owner; `[a-z][a-z0-9_]*`. Must not shadow a built-in type. */
  type: string;
  /** Human label for the authoring UI (defaults to `type`). */
  title?: string;
  /** One line shown to the composer LLM — when to reach for this component. */
  goodFor: string;
  /**
   * `""` ⇒ a STATIC component (no data, never hydrates; renders from its config).
   * Otherwise the CanonicalDataShape it consumes, so the agent wires a dataPlan.
   */
  dataShape: UserComponentDataShape;
  /** Default grid size. */
  defaultSize: { w: number; h: number };
  /** View kinds this component suits (advisory for the composer). */
  viewKinds?: ViewKind[];
  render: UserComponentRender;
}

/** A stored user component (input + identity/ownership/timestamps). */
export interface UserComponentInfo extends UserComponentInput {
  id: string;
  ownerId: string;
  createdAt: string;
  updatedAt: string;
}

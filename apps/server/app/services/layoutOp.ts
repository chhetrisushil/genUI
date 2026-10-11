import type { HydrationPriority } from "@genui/shared";

/**
 * The server-internal legacy visual-edit op (move / resize / configure / remove). It is NOT part of
 * the wire contract any more (6.3 D1a removed it from `@genui/shared`'s `api.ts`): the PATCH
 * `/layout` body is loom-ui `Operation`s only, and `/edit` takes a `DisplayEditOp`. It survives
 * only as the planner's and the deterministic refine's internal op language, until D1b/D1c retire
 * the legacy fold.
 */
export type LayoutOp =
  | { op: "move"; componentId: string; x: number; y: number }
  | { op: "resize"; componentId: string; x: number; y: number; w: number; h: number }
  | {
      op: "configure";
      componentId: string;
      config: Record<string, unknown>;
      title?: string;
      priority?: HydrationPriority;
    }
  | { op: "remove"; componentId: string };

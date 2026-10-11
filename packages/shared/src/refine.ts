/**
 * Conversational refinement (GenUI Authoring Platform §3.4 / Phase 3). A natural-language
 * instruction becomes a set of high-level EDIT INTENTS (easy for a model to emit and validate): the
 * schema the refine flow asks the model for. They are materialized DETERMINISTICALLY into loom-ui
 * `Operation`s by `apps/server/app/authoring/refine.ts`.
 */
import { z } from "zod";

// ── Edit-intent DSL (what the model emits) ───────────────────────────────────

export type EditIntent =
  | {
      op: "add";
      parent: string;
      component: string;
      title?: string;
      role?: "what" | "why";
      span?: number;
    }
  | { op: "addContainer"; parent: string; direction: "row" | "column" | "grid"; span?: number }
  | { op: "remove"; node: string }
  | { op: "setTitle"; node: string; title: string }
  | { op: "move"; node: string; parent: string };

export const EditIntentSchema: z.ZodType<EditIntent> = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("add"),
    parent: z.string(),
    component: z.string(),
    title: z.string().optional(),
    role: z.enum(["what", "why"]).optional(),
    span: z.number().int().min(1).max(12).optional(),
  }),
  z.object({
    op: z.literal("addContainer"),
    parent: z.string(),
    direction: z.enum(["row", "column", "grid"]),
    span: z.number().int().min(1).max(12).optional(),
  }),
  z.object({ op: z.literal("remove"), node: z.string() }),
  z.object({ op: z.literal("setTitle"), node: z.string(), title: z.string() }),
  z.object({ op: z.literal("move"), node: z.string(), parent: z.string() }),
]) as z.ZodType<EditIntent>;

export const RefinePlanSchema = z.object({
  summary: z.string(),
  edits: z.array(EditIntentSchema),
});
export type RefinePlan = z.infer<typeof RefinePlanSchema>;

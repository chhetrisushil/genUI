import { z } from "zod";
import { isKnownWidgetFor, isStaticWidgetFor } from "./catalogue";

// ── Zod gates for every LLM output ───────────────────────────────────────────
// Gemini's JSON is disciplined (responseMimeType) but never trusted: each
// effect's parseResponse runs these schemas and the flows retry once with the
// zod error appended before failing typed.

export const IntentSpecSchema = z.object({
  title: z.string().min(1).max(120),
  timerange: z.object({
    from: z.string(),
    to: z.string(),
    granularity: z.enum(["hour", "day", "week"]),
  }),
  filters: z
    .object({
      region: z.enum(["NA", "EMEA", "APAC", "LATAM"]).optional(),
      category: z.string().optional(),
    })
    .default({}),
  what: z.array(z.object({ metric: z.string(), description: z.string() })).min(1),
  why: z.array(z.object({ metric: z.string(), description: z.string() })),
});
export type IntentSpec = z.infer<typeof IntentSpecSchema>;

const PositionSchema = z.object({
  x: z.number().int().min(0).max(11),
  y: z.number().int().min(0).max(60),
  w: z.number().int().min(2).max(12),
  h: z.number().int().min(2).max(10),
});

/** View kinds a plan may declare (mirrors @genui/shared ViewKind). */
export const ViewKindSchema = z.enum(["grid", "form", "wizard", "doc", "stack"]);

/** One interactive form field (mirrors @genui/shared FormField). Shared by form
 * OUTPUT components and wizard steps, so both accept the same kinds/constraints. */
export const FormFieldSchema = z.object({
  name: z.string().regex(/^\w+$/),
  label: z.string().min(1),
  kind: z.enum(["text", "textarea", "number", "select", "multiselect", "date", "checkbox"]),
  options: z.array(z.string()).optional(),
  required: z.boolean().optional(),
  default: z.string().optional(),
  placeholder: z.string().optional(),
  min: z.union([z.number(), z.string()]).optional(),
  max: z.union([z.number(), z.string()]).optional(),
  minLength: z.number().optional(),
  maxLength: z.number().optional(),
  pattern: z.string().optional(),
});

/** Shape of a "form" component's config (config.form + config.submit). Enforced
 * so an LLM-generated form is well-formed and its submit template is present. */
export const FormComponentConfigSchema = z.object({
  form: z.object({
    submitLabel: z.string().optional(),
    fields: z.array(FormFieldSchema).min(1).max(12),
  }),
  submit: z.object({ label: z.string().optional(), promptTemplate: z.string().min(1) }),
});

/** Shape of a "controls" component's config: a filter panel whose fields bind to
 * dashboard parameters (config.controls). No submit template — submitting sets
 * hydrate-time param overrides, not a generation prompt. */
export const ControlsComponentConfigSchema = z.object({
  controls: z.object({
    submitLabel: z.string().optional(),
    fields: z.array(FormFieldSchema).min(1).max(12),
  }),
  submitLabel: z.string().optional(),
});

/** An LLM-generated wizard: an ordered sequence of form steps plus the
 * culminating dashboard request. Each step's form reuses FormFieldSchema; the
 * promptTemplate references every step's field names via {{fieldName}}. */
export const WizardPlanSchema = z.object({
  title: z.string().max(120).optional(),
  promptTemplate: z.string().min(1),
  steps: z
    .array(
      z.object({
        id: z.string().regex(/^[a-z][a-z0-9_-]{0,40}$/),
        title: z.string().optional(),
        question: z.string().optional(),
        form: z.object({
          submitLabel: z.string().optional(),
          fields: z.array(FormFieldSchema).min(1).max(8),
        }),
      })
    )
    .min(1)
    .max(5),
});
export type WizardPlan = z.infer<typeof WizardPlanSchema>;

/**
 * The planned-component schema, scoped to an owner: the `type` gate and the
 * static-vs-data discrimination resolve against the built-ins PLUS that owner's
 * registered components. `ownerId === undefined` ⇒ built-ins only. Built as a
 * factory (not a constant) so the owner's catalogue is consulted at parse time;
 * the LLM effects build it per request from the recorded ownerId.
 */
export function plannedComponentSchema(ownerId?: string) {
  return z
    .object({
      id: z.string().regex(/^[a-z][a-z0-9_-]{0,30}$/),
      // Open widget type: any registered widget (compose/catalogue.ts), not a
      // fixed union — so new output types need no schema change here.
      type: z
        .string()
        .refine((t) => isKnownWidgetFor(ownerId, t), { message: "unknown widget type" }),
      title: z.string().min(1).max(80),
      role: z.enum(["what", "why"]),
      position: PositionSchema,
      /** Optional view membership (omit ⇒ the default grid view). */
      viewId: z.string().optional(),
      priority: z.enum(["P0", "P1", "P2"]),
      config: z.record(z.unknown()).default({}),
      /** Absent for a STATIC widget (its content is in config.text). */
      dataPlan: z
        .object({
          tool: z.string(),
          params: z.record(z.unknown()).default({}),
          dependsOn: z.array(z.string()).default([]),
          // Optional: omit when a built-in reshaper covers this tool→widget mapping.
          reshapeScript: z.string().min(1).optional(),
        })
        .optional(),
    })
    .superRefine((c, ctx) => {
      const isStatic = isStaticWidgetFor(ownerId, c.type);
      if (isStatic) {
        // A static widget carries inline content, not a data source: a note's
        // config.text, a form's config.form, or a control panel's config.controls.
        const hasText = typeof c.config.text === "string" && c.config.text.trim().length > 0;
        const hasForm = c.config.form !== undefined;
        const hasControls = c.config.controls !== undefined;
        if (!hasText && !hasForm && !hasControls) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `static widget "${c.id}" (${c.type}) needs config.text, config.form, or config.controls`,
            path: ["config"],
          });
        } else if (hasForm) {
          // Validate the form's shape so its fields + submit template are usable.
          const parsed = FormComponentConfigSchema.safeParse(c.config);
          if (!parsed.success) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `form widget "${c.id}" has an invalid config.form/config.submit: ${JSON.stringify(parsed.error.issues).slice(0, 300)}`,
              path: ["config"],
            });
          }
        } else if (hasControls) {
          // Validate the control panel's fields so each binds to a usable param.
          const parsed = ControlsComponentConfigSchema.safeParse(c.config);
          if (!parsed.success) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `controls widget "${c.id}" has an invalid config.controls: ${JSON.stringify(parsed.error.issues).slice(0, 300)}`,
              path: ["config"],
            });
          }
        }
      } else if (c.dataPlan === undefined) {
        // A data widget must name a tool.
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `widget "${c.id}" (${c.type}) needs a dataPlan`,
          path: ["dataPlan"],
        });
      }
    });
}

/** Built-ins-only planned-component schema (back-compat for existing importers). */
export const PlannedComponentSchema = plannedComponentSchema();
export type PlannedComponent = z.infer<typeof PlannedComponentSchema>;

/** The compose-plan OBJECT, scoped to an owner (see `plannedComponentSchema`).
 * Kept un-refined so `generatePlanSchema` can still `.extend()` it — a
 * superRefine yields a ZodEffects, which cannot be extended. */
function composePlanObject(ownerId?: string) {
  return z.object({
    summary: z.string().min(1).max(600),
    components: z.array(plannedComponentSchema(ownerId)).min(1).max(10),
    /** Optional views: group components into forms/wizards/docs/extra grids. Omit
     * for a plain dashboard (one implicit grid). Components reference a view by id. */
    views: z
      .array(z.object({ id: z.string(), kind: ViewKindSchema, title: z.string().optional() }))
      .max(8)
      .optional(),
  });
}

/**
 * Component ids are the manifest's primary key, so a duplicate has to die here.
 *
 * Nothing downstream treats them as anything else: `selectWaves` builds its
 * lookup by id, `{{nodes.<id>.output…}}` resolves through it, and refine matches
 * a stored checkpoint's components by it. A repeated id makes every one of those
 * silently pick a winner — the dependent node reads the wrong widget's output,
 * and a refine drops the loser — with no error on any path. The zod gate is the
 * only place that can see the whole component list at once.
 */
function uniqueComponentIds(plan: { components: { id: string }[] }, ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  for (const [i, c] of plan.components.entries()) {
    if (seen.has(c.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `duplicate component id "${c.id}" — every component needs its own id`,
        path: ["components", i, "id"],
      });
    }
    seen.add(c.id);
  }
}

/** The compose-plan schema, scoped to an owner (see `plannedComponentSchema`). */
export function composePlanSchema(ownerId?: string) {
  return composePlanObject(ownerId).superRefine(uniqueComponentIds);
}

export const ComposePlanSchema = composePlanSchema();
export type ComposePlan = z.infer<typeof ComposePlanSchema>;

/** The merged generate call emits the title too (no separate intent step). */
export function generatePlanSchema(ownerId?: string) {
  return composePlanObject(ownerId)
    .extend({ title: z.string().min(1).max(120) })
    .superRefine(uniqueComponentIds);
}

export const GeneratePlanSchema = generatePlanSchema();
export type GeneratePlan = z.infer<typeof GeneratePlanSchema>;

export const RepairOutputSchema = z.object({
  reshapeScript: z.string().min(1),
});
export type RepairOutput = z.infer<typeof RepairOutputSchema>;

/**
 * Runtime validator for what a reshape script must produce.
 *
 * NUMBERS MUST BE FINITE. `z.number()` rejects NaN but ACCEPTS ±Infinity, and a
 * reshape script reaches Infinity the easy way — dividing by a count that
 * happened to be zero, or summing a column that overflowed. It then passed this
 * gate, was stored, and reached the widgets, where it became the axis maximum
 * and scaled every real value to nothing. Rejecting it HERE is what matters:
 * this is the only point where the failure is still attached to the script that
 * caused it, so the retry pass can tell the model to fix it. The widgets guard
 * themselves too, but by then nobody knows whose fault it was.
 */
const finite = () => z.number().finite();

export const CanonicalDataShapeSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("timeseries"),
    series: z
      .array(
        z.object({
          label: z.string(),
          unit: z.string().optional(),
          axis: z.enum(["left", "right"]).optional(),
          points: z.array(z.object({ timestamp: z.string(), value: finite() })),
        })
      )
      .min(1),
  }),
  z.object({
    type: z.literal("table"),
    columns: z.array(z.string()).min(1),
    rows: z.array(z.array(z.union([z.string(), finite(), z.null()]))),
  }),
  z.object({
    type: z.literal("metric"),
    value: finite(),
    unit: z.string().optional(),
    label: z.string().optional(),
    deltaPct: finite().nullable().optional(),
  }),
  z.object({
    type: z.literal("bars"),
    unit: z.string().optional(),
    bars: z.array(z.object({ label: z.string(), value: finite() })),
  }),
  z.object({
    type: z.literal("status"),
    level: z.enum(["ok", "warning", "critical"]),
    headline: z.string(),
    detail: z.string().optional(),
  }),
]);

/** LLM step results carry success or a parse failure the flow can retry on. */
/** Token usage from the model call, threaded up so flows can accumulate it. */
export type LlmUsage = { inputTokens: number; outputTokens: number };

export type LlmParsed<T> = ({ ok: true; value: T } | { ok: false; error: string; raw: string }) & {
  usage?: LlmUsage;
};

/** Attach a model call's usage to a parsed result (usage survives even a parse
 * failure — the tokens were still spent). */
export function withUsage<T>(parsed: LlmParsed<T>, usage?: LlmUsage): LlmParsed<T> {
  return usage !== undefined ? { ...parsed, usage } : parsed;
}

/** Fold one LLM call's usage into a running {input, output} total (in place). A
 * flow makes up to 4 calls per op, so the per-op token count sums them all. */
export function sumUsage(acc: { input: number; output: number }, usage?: LlmUsage): void {
  if (usage !== undefined) {
    acc.input += usage.inputTokens;
    acc.output += usage.outputTokens;
  }
}

export function parseWith<S extends z.ZodTypeAny>(schema: S, raw: string): LlmParsed<z.output<S>> {
  const stripped = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  try {
    const parsed = JSON.parse(stripped) as unknown;
    const result = schema.safeParse(parsed);
    if (result.success) return { ok: true, value: result.data };
    return {
      ok: false,
      error: JSON.stringify(result.error.issues).slice(0, 2000),
      raw: stripped.slice(0, 4000),
    };
  } catch (err) {
    return { ok: false, error: `invalid JSON: ${String(err)}`, raw: stripped.slice(0, 4000) };
  }
}

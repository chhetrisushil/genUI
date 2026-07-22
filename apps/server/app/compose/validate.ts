import { z } from "zod";
import { isKnownWidget, isStaticWidget } from "./catalogue";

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

export const PlannedComponentSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9_-]{0,30}$/),
    // Open widget type: any registered widget (compose/catalogue.ts), not a fixed
    // union — so new output types need no schema change here.
    type: z.string().refine(isKnownWidget, { message: "unknown widget type" }),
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
    const isStatic = isStaticWidget(c.type);
    if (isStatic) {
      // A static widget carries inline content, not a data source: a note's
      // config.text or a form's config.form.
      const hasText = typeof c.config.text === "string" && c.config.text.trim().length > 0;
      const hasForm = c.config.form !== undefined;
      if (!hasText && !hasForm) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `static widget "${c.id}" (${c.type}) needs config.text or config.form`,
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
export type PlannedComponent = z.infer<typeof PlannedComponentSchema>;

export const ComposePlanSchema = z.object({
  summary: z.string().min(1).max(600),
  components: z.array(PlannedComponentSchema).min(1).max(10),
  /** Optional views: group components into forms/wizards/docs/extra grids. Omit
   * for a plain dashboard (one implicit grid). Components reference a view by id. */
  views: z
    .array(z.object({ id: z.string(), kind: ViewKindSchema, title: z.string().optional() }))
    .max(8)
    .optional(),
});
export type ComposePlan = z.infer<typeof ComposePlanSchema>;

/** The merged generate call emits the title too (no separate intent step). */
export const GeneratePlanSchema = ComposePlanSchema.extend({
  title: z.string().min(1).max(120),
});
export type GeneratePlan = z.infer<typeof GeneratePlanSchema>;

export const RepairOutputSchema = z.object({
  reshapeScript: z.string().min(1),
});
export type RepairOutput = z.infer<typeof RepairOutputSchema>;

/** Runtime validator for what a reshape script must produce. */
export const CanonicalDataShapeSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("timeseries"),
    series: z
      .array(
        z.object({
          label: z.string(),
          unit: z.string().optional(),
          axis: z.enum(["left", "right"]).optional(),
          points: z.array(z.object({ timestamp: z.string(), value: z.number() })),
        })
      )
      .min(1),
  }),
  z.object({
    type: z.literal("table"),
    columns: z.array(z.string()).min(1),
    rows: z.array(z.array(z.union([z.string(), z.number(), z.null()]))),
  }),
  z.object({
    type: z.literal("metric"),
    value: z.number(),
    unit: z.string().optional(),
    label: z.string().optional(),
    deltaPct: z.number().nullable().optional(),
  }),
  z.object({
    type: z.literal("bars"),
    unit: z.string().optional(),
    bars: z.array(z.object({ label: z.string(), value: z.number() })),
  }),
  z.object({
    type: z.literal("status"),
    level: z.enum(["ok", "warning", "critical"]),
    headline: z.string(),
    detail: z.string().optional(),
  }),
]);

/** LLM step results carry success or a parse failure the flow can retry on. */
export type LlmParsed<T> = { ok: true; value: T } | { ok: false; error: string; raw: string };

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

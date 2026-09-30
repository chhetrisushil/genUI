import type { A2UIView, UserComponentInfo, UserComponentInput } from "@genui/shared";
import { z } from "zod";
import {
  type CatalogueEntry,
  allWidgets,
  isKnownWidget,
  registerUserWidget,
  unregisterUserWidget,
} from "../compose/catalogue";
import { UserFacingError } from "../errors";
import type { Queryable } from "../store/content";
import {
  deleteUserComponent,
  listAllUserComponents,
  listUserComponents,
  upsertUserComponent,
} from "../store/userComponents";

// ── User-component service ────────────────────────────────────────────────────
// Validates an authoring payload, turns it into a catalogue entry, persists it,
// and registers it into the owner-scoped in-memory registry so the composer can
// use it immediately. The inverse on delete. At boot, every stored component is
// folded back into the registry.

const CANONICAL_SHAPES = ["", "timeseries", "table", "metric", "bars", "status"] as const;

const A2UIViewSchema: z.ZodType<A2UIView> = z.object({
  catalogId: z.string().optional(),
  nodes: z
    .array(z.object({ id: z.string(), component: z.string() }).passthrough())
    .min(1)
    .refine((nodes) => nodes.some((n) => n.id === "root"), {
      message: "a declarative view needs a node with id 'root'",
    }),
});

/** Cap on custom render code — a sane bound on what we store and post into the
 * sandbox (the sandbox is the security boundary; this is just hygiene). */
const MAX_CODE_BYTES = 64 * 1024;

const UserComponentInputSchema: z.ZodType<UserComponentInput> = z.object({
  type: z
    .string()
    .regex(/^[a-z][a-z0-9_]{1,39}$/, "type must be lower_snake_case, 2-40 chars")
    .refine((t) => !isKnownWidget(t), { message: "type collides with a built-in widget" }),
  title: z.string().min(1).max(80).optional(),
  goodFor: z.string().min(1).max(400),
  dataShape: z.enum(CANONICAL_SHAPES),
  defaultSize: z.object({
    w: z.number().int().min(2).max(12),
    h: z.number().int().min(1).max(12),
  }),
  viewKinds: z.array(z.enum(["grid", "form", "wizard", "doc", "stack"])).optional(),
  render: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("declarative"), view: A2UIViewSchema }),
    z.object({ kind: z.literal("code"), code: z.string().min(1).max(MAX_CODE_BYTES) }),
  ]),
});

/** The canonical-shape spec string a built-in with this shape shows the LLM —
 * reused so a data-bound user component gets the same reshape contract. */
function shapeSpecFor(dataShape: string): string {
  if (dataShape === "") return "no data — a STATIC component; it renders from its definition";
  const builtin = allWidgets().find((w) => !w.static && w.canonicalShape === dataShape);
  return builtin?.shape ?? `{ "type": "${dataShape}", ... }`;
}

/** Project the stored authoring payload onto the server catalogue entry the
 * composer/validation consume. */
export function toCatalogueEntry(input: UserComponentInput): CatalogueEntry {
  const isStatic = input.dataShape === "";
  return {
    type: input.type,
    canonicalShape: input.dataShape,
    shape: shapeSpecFor(input.dataShape),
    goodFor: input.goodFor,
    defaultSize: input.defaultSize,
    viewKinds: input.viewKinds,
    static: isStatic,
    render: input.render,
  };
}

/** Validate + persist + register a component for an owner. */
export async function createUserComponent(
  ownerId: string,
  raw: unknown
): Promise<UserComponentInfo> {
  const parsed = UserComponentInputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new UserFacingError(
      `invalid component: ${JSON.stringify(parsed.error.issues).slice(0, 400)}`,
      400
    );
  }
  const info = await upsertUserComponent(ownerId, parsed.data);
  registerUserWidget(ownerId, toCatalogueEntry(parsed.data));
  return info;
}

/** An owner's components. */
export function getUserComponents(ownerId: string): Promise<UserComponentInfo[]> {
  return listUserComponents(ownerId);
}

/** Remove a component (persistence + registry). Throws 404 if absent. */
export async function removeUserComponent(ownerId: string, type: string): Promise<void> {
  const removed = await deleteUserComponent(ownerId, type);
  if (!removed) throw new UserFacingError("component not found", 404);
  unregisterUserWidget(ownerId, type);
}

/** Boot: fold every stored component back into the owner-scoped registry. */
export async function loadUserComponentsIntoRegistry(db?: Queryable): Promise<number> {
  const all = await listAllUserComponents(db);
  for (const info of all) {
    registerUserWidget(info.ownerId, toCatalogueEntry(info));
  }
  return all.length;
}

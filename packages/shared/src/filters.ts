/**
 * The filter catalogue: every dimension a generated dashboard can be re-scoped
 * by, captured at generation time from the TOOL INPUT SCHEMAS its widgets are
 * bound to.
 *
 * Why derive rather than let the composer invent it: a filter is only real if
 * the tool behind the widget accepts that argument. The `controls` widget asks
 * the LLM to name parameters it believes exist, which is a guess that can drift
 * from the backend; the schema is the ground truth, it is already pinned per
 * node (`expectedSchemaHash`), and reading it is deterministic and LLM-free. So
 * generation captures the whole surface once, and a viewer can filter by
 * anything the data sources genuinely support — not only by what the plan
 * happened to bake in.
 *
 * Two levels, both asked of the same derivation:
 *   • WIDGET — what one widget's tool accepts (`byComponent`).
 *   • DASHBOARD — a parameter ≥2 widgets accept, so setting it re-scopes the
 *     page coherently (`dashboard`). This mirrors hydration's own rule: an
 *     override reaches exactly the nodes that accept that parameter.
 *
 * Pure and isomorphic — the server derives it at compose time, the client reads
 * it to render controls.
 */

/** How a viewer supplies the value. */
export type FilterControl =
  /** A `params` override on hydrate (reaches every widget that accepts it). */
  | "param"
  /** The dashboard time window (`timeRange`), which rewrites from/to anchors. */
  | "timeRange";

export type FilterKind = "enum" | "text" | "number" | "boolean" | "date" | "daterange";

export interface FilterSpec {
  /** Tool parameter name — the key a hydrate `params` override uses. */
  name: string;
  /** Human label, derived from the name unless the schema describes one. */
  label: string;
  kind: FilterKind;
  control: FilterControl;
  /** One line from the schema's `description`, when it has one. */
  description?: string;
  /** Allowed values, unioned across the widgets that accept this parameter. */
  options?: string[];
  /** The parameter takes a list of values. */
  multi?: boolean;
  /**
   * Required by at least one accepting widget's schema — clearing it would
   * break that tool call, so a UI must not offer a blank/"All" choice.
   */
  required: boolean;
  /** Component ids this filter reaches. */
  appliesTo: string[];
  /** ≥2 widgets ⇒ a page-level control; exactly one ⇒ that widget's own. */
  scope: "dashboard" | "widget";
  /** The literal generation baked, when it baked one (never a token/template). */
  value?: string | number | boolean | string[];
}

export interface FilterCatalogue {
  /** Filters that re-scope two or more widgets at once. */
  dashboard: FilterSpec[];
  /** componentId → every filter that widget accepts (dashboard ones included). */
  byComponent: Record<string, FilterSpec[]>;
}

/** One widget's binding, neutral between the studio manifest and a blueprint provider. */
export interface FilterSource {
  componentId: string;
  tool: string;
  /** What generation baked: literals, `$now` tokens, `{{nodes.…}}` templates. */
  params: Record<string, unknown>;
  /** The tool's JSON Schema for its input. */
  inputSchema: Record<string, unknown>;
}

/** Injected by the runtime per call — never a user-facing dimension. */
const RESERVED = new Set(["__user"]);
/** The window anchors; they are the dashboard's time range, not two free params. */
const TIME_ANCHORS = new Set(["from", "to"]);
const DEPENDENCY_TEMPLATE = /^\{\{nodes\./;
const TIME_TOKEN = /^\$now(-\d+[hdw])?$/;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function humanize(name: string): string {
  const words = name
    .replace(/[_-]+/g, " ")
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .trim();
  return words.charAt(0).toUpperCase() + words.slice(1).toLowerCase();
}

function stringEnum(schema: Record<string, unknown>): string[] | undefined {
  const raw = Array.isArray(schema.enum) ? schema.enum : undefined;
  const values = raw?.filter((v): v is string => typeof v === "string");
  return values !== undefined && values.length > 0 ? values : undefined;
}

function kindOf(schema: Record<string, unknown>, hasEnum: boolean): FilterKind {
  if (hasEnum) return "enum";
  const type = schema.type;
  if (type === "number" || type === "integer") return "number";
  if (type === "boolean") return "boolean";
  if (schema.format === "date" || schema.format === "date-time") return "date";
  return "text";
}

/** A value a viewer could see as the current setting — tokens and templates are neither. */
function literalValue(value: unknown): FilterSpec["value"] | undefined {
  if (typeof value === "string") {
    return DEPENDENCY_TEMPLATE.test(value) || TIME_TOKEN.test(value) ? undefined : value;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) return value as string[];
  return undefined;
}

interface Accumulated {
  name: string;
  label: string;
  description?: string;
  kinds: Set<FilterKind>;
  /** undefined once ANY accepting widget leaves the value unconstrained. */
  options?: Set<string>;
  unconstrained: boolean;
  multi: boolean;
  required: boolean;
  appliesTo: string[];
  value?: FilterSpec["value"];
}

/**
 * A parameter is filterable for a widget when the tool declares it and the plan
 * has not wired it to another node's output — overriding a dependency-fed
 * argument would break the DAG, not filter it.
 */
export function filterableParams(source: FilterSource): string[] {
  const properties = asRecord(asRecord(source.inputSchema)?.properties) ?? {};
  return Object.keys(properties).filter((name) => {
    if (RESERVED.has(name) || TIME_ANCHORS.has(name)) return false;
    const baked = source.params[name];
    return !(typeof baked === "string" && DEPENDENCY_TEMPLATE.test(baked));
  });
}

/** Derive the widget- and dashboard-level filter catalogue for a set of bound widgets. */
export function deriveFilterCatalogue(sources: readonly FilterSource[]): FilterCatalogue {
  const acc = new Map<string, Accumulated>();
  const timeWindowWidgets: string[] = [];

  for (const source of sources) {
    const schema = asRecord(source.inputSchema) ?? {};
    const properties = asRecord(schema.properties) ?? {};
    const required = new Set(
      (Array.isArray(schema.required) ? schema.required : []).filter(
        (r): r is string => typeof r === "string"
      )
    );

    // The window is one dashboard-level control, not two opaque string params.
    if ([...TIME_ANCHORS].every((anchor) => anchor in properties)) {
      timeWindowWidgets.push(source.componentId);
    }

    for (const name of filterableParams(source)) {
      const property = asRecord(properties[name]) ?? {};
      const isArray = property.type === "array";
      const item = isArray ? (asRecord(property.items) ?? {}) : property;
      const options = stringEnum(item);
      const description =
        typeof property.description === "string" ? property.description : undefined;

      let entry = acc.get(name);
      if (entry === undefined) {
        entry = {
          name,
          label: humanize(name),
          ...(description !== undefined && { description }),
          kinds: new Set<FilterKind>(),
          unconstrained: false,
          multi: false,
          required: false,
          appliesTo: [],
        };
        acc.set(name, entry);
      }

      entry.kinds.add(kindOf(item, options !== undefined));
      entry.multi = entry.multi || isArray;
      entry.required = entry.required || required.has(name);
      entry.appliesTo.push(source.componentId);
      if (entry.description === undefined && description !== undefined) {
        entry.description = description;
      }
      // Option domains union across widgets; one widget accepting anything makes
      // the whole filter unconstrained — offering a closed list would be a lie.
      if (options === undefined) {
        entry.unconstrained = true;
      } else {
        const domain = (entry.options ??= new Set<string>());
        for (const option of options) domain.add(option);
      }
      // First baked literal wins as the shown value; widgets can disagree, and
      // the dashboard-level control has to show something.
      if (entry.value === undefined) {
        const value = literalValue(source.params[name]);
        if (value !== undefined) entry.value = value;
      }
    }
  }

  const specs: FilterSpec[] = [...acc.values()].map((entry) => {
    const enumerable = !entry.unconstrained && entry.options !== undefined;
    const kind: FilterKind = enumerable
      ? "enum"
      : entry.kinds.size === 1
        ? [...entry.kinds][0]
        : "text";
    return {
      name: entry.name,
      label: entry.label,
      kind,
      control: "param",
      ...(entry.description !== undefined && { description: entry.description }),
      // Values stay as suggestions even when one widget is unconstrained: they
      // are still every value the constrained widgets will accept.
      ...(entry.options !== undefined && { options: [...entry.options].sort() }),
      ...(entry.multi && { multi: true }),
      required: entry.required,
      appliesTo: entry.appliesTo,
      scope: entry.appliesTo.length > 1 ? "dashboard" : "widget",
      ...(entry.value !== undefined && { value: entry.value }),
    };
  });

  if (timeWindowWidgets.length > 0) {
    specs.unshift({
      name: "timeRange",
      label: "Time range",
      kind: "daterange",
      control: "timeRange",
      description: "The window every time-bound widget is fetched for.",
      required: true,
      appliesTo: timeWindowWidgets,
      // Always page-level, even with a single time-bound widget: hydration
      // rewrites the anchors for the whole dashboard at once, and `timeRange`
      // on the layout is already a dashboard-level fact. Scoping it by how many
      // widgets happen to be time-bound would contradict the control it maps to.
      scope: "dashboard",
    });
  }

  return index(
    specs,
    sources.map((s) => s.componentId)
  );
}

/** Build both views over one set of specs, so they can never disagree. */
function index(specs: FilterSpec[], componentIds: readonly string[]): FilterCatalogue {
  const byComponent: Record<string, FilterSpec[]> = {};
  for (const componentId of componentIds) byComponent[componentId] = [];
  for (const spec of specs) {
    for (const componentId of spec.appliesTo) byComponent[componentId]?.push(spec);
  }
  return { dashboard: specs.filter((s) => s.scope === "dashboard"), byComponent };
}

/**
 * Narrow a captured catalogue to the components that still exist.
 *
 * A dashboard's widgets change after generation — validation drops the ones
 * whose wiring failed, and a visual edit removes them outright — while the
 * catalogue was derived from the original set. Left alone it would advertise a
 * page-level filter that reaches a widget nobody can see, and a filter that now
 * touches a single widget would still claim dashboard scope. Re-index instead of
 * re-deriving: the schemas are gone by then, but the specs themselves are still
 * exactly right for the widgets that survived.
 */
export function pruneFilterCatalogue(
  catalogue: FilterCatalogue | undefined,
  componentIds: readonly string[]
): FilterCatalogue | undefined {
  if (catalogue === undefined) return undefined;
  const kept = new Set(componentIds);
  const seen = new Set<string>();
  const specs: FilterSpec[] = [];

  // Iterate the per-component index, not `dashboard` first: it holds every spec
  // (a page-level filter is by definition in ≥2 components) and preserves the
  // order the widgets were captured in, so pruning nothing changes nothing.
  for (const spec of Object.values(catalogue.byComponent).flat()) {
    if (seen.has(spec.name)) continue;
    seen.add(spec.name);
    const appliesTo = spec.appliesTo.filter((id) => kept.has(id));
    if (appliesTo.length === 0) continue;
    specs.push({
      ...spec,
      appliesTo,
      // The window stays a page control however few widgets are left.
      scope: spec.control === "timeRange" || appliesTo.length > 1 ? "dashboard" : "widget",
    });
  }

  if (specs.length === 0) return undefined;
  return index(
    specs,
    componentIds.filter((id) => id in catalogue.byComponent)
  );
}

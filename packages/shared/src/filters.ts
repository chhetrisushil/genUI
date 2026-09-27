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

import type { FormField } from "./api.js";

/** How a viewer supplies the value. */
export type FilterControl =
  /** A `params` override on hydrate (reaches every widget that accepts it). */
  | "param"
  /** The dashboard time window (`timeRange`), which rewrites from/to anchors. */
  | "timeRange";

export type FilterKind = "enum" | "text" | "number" | "boolean" | "date" | "daterange";

/**
 * A value a viewer can put on the wire for a filter. Widened past string/string[]
 * so a `number` or `boolean` dimension survives the trip as itself: the override
 * lands directly in the tool's arguments, and a boolean parameter sent as the
 * string "false" is a schema violation, not a filter.
 */
export type FilterValue = string | number | boolean | string[];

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
  value?: FilterValue;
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

/**
 * A baked argument fed from another node: a `{{nodes.…}}` template, alone or anywhere inside a
 * list or object. Overriding one breaks the graph, and its text names a node and a field path —
 * provider content that never belongs in a viewer's filter bar (spec §3.3).
 */
function isDependent(value: unknown): boolean {
  if (typeof value === "string") return DEPENDENCY_TEMPLATE.test(value);
  if (Array.isArray(value)) return value.some(isDependent);
  if (value !== null && typeof value === "object") return Object.values(value).some(isDependent);
  return false;
}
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
  if (Array.isArray(value) && value.every((v) => typeof v === "string") && !isDependent(value))
    return value as string[];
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
    return !isDependent(source.params[name]);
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

/**
 * A captured catalogue without any filter whose shown value is a node template.
 *
 * `filterableParams` once only recognised a template as a bare string, so a catalogue captured
 * before that was fixed can hold a list-valued filter (`skus: ["{{nodes.top.output.rows[0].sku}}"]`)
 * whose value names a node and a field path. Such a filter was never a real control — the
 * argument is a graph edge — so it is dropped on the way out rather than shown. Returns the SAME
 * catalogue when nothing is dependent.
 */
export function withoutDependentFilters(
  catalogue: FilterCatalogue | undefined
): FilterCatalogue | undefined {
  if (catalogue === undefined) return undefined;
  const keep = (s: FilterSpec): boolean => !isDependent(s.value);
  const all = [...catalogue.dashboard, ...Object.values(catalogue.byComponent).flat()];
  if (all.every(keep)) return catalogue;
  const byComponent: Record<string, FilterSpec[]> = {};
  for (const [id, specs] of Object.entries(catalogue.byComponent))
    Object.defineProperty(byComponent, id, {
      value: specs.filter(keep),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  return { dashboard: catalogue.dashboard.filter(keep), byComponent };
}

// ── Rendering the catalogue ──────────────────────────────────────────────────
// A captured filter becomes a control by way of the FormField vocabulary every
// other form surface already speaks (the wizard, the clarification gate, the
// form widget). Reusing it means the filter bar renders and validates through
// the SAME renderField/collectFieldValues path as the rest of the product, so a
// select looks and behaves identically wherever it appears — and the mapping
// stays a pure function, testable without a DOM.

/** Specs a viewer sets as tool arguments — the window is its own picker. */
export function paramFilters(specs: readonly FilterSpec[]): FilterSpec[] {
  return specs.filter((s) => s.control === "param");
}

/** The window spec, when the catalogue has one. */
export function timeRangeFilter(specs: readonly FilterSpec[]): FilterSpec | undefined {
  return specs.find((s) => s.control === "timeRange");
}

/** A filter's baked value in the string form a rendered control seeds from. */
function defaultOf(spec: FilterSpec): string | undefined {
  if (spec.value === undefined) return undefined;
  // A multi-valued default is comma-joined — the shape `renderField` preselects
  // a multiselect from.
  return Array.isArray(spec.value) ? spec.value.join(",") : String(spec.value);
}

/**
 * Project one captured filter onto the form field that sets it.
 *
 * An OPTIONAL enum gains a leading blank option: "no selection" has to be
 * expressible, because clearing a filter is as meaningful as setting one, and
 * hydration reads a blank as "keep the widget's baked default". A REQUIRED one
 * doesn't get that choice — clearing it would break the tool call.
 */
export function filterField(spec: FilterSpec): FormField {
  const base = {
    name: spec.name,
    label: spec.label,
    required: spec.required,
    ...(spec.description !== undefined && { placeholder: spec.description }),
    ...(defaultOf(spec) !== undefined && { default: defaultOf(spec) }),
  };
  if (spec.kind === "enum") {
    const options = spec.options ?? [];
    if (spec.multi) return { ...base, kind: "multiselect", options };
    return { ...base, kind: "select", options: spec.required ? options : ["", ...options] };
  }
  // A list the schema leaves open (a `skus` array with no enum) has no pickable
  // domain, so it is typed as a comma-separated list rather than dropped — the
  // tool takes several values and a viewer must be able to give several.
  if (spec.multi) {
    return { ...base, kind: "text", placeholder: spec.description ?? "comma-separated" };
  }
  if (spec.kind === "boolean") return { ...base, kind: "checkbox" };
  if (spec.kind === "number") return { ...base, kind: "number" };
  if (spec.kind === "date") return { ...base, kind: "date" };
  // `daterange` never reaches here (it is the timeRange control, not a param).
  return { ...base, kind: "text" };
}

/** Every param filter as a form field, in catalogue order. */
export function filterFields(specs: readonly FilterSpec[]): FormField[] {
  return paramFilters(specs).map(filterField);
}

/**
 * Coerce collected control values into the hydrate `params` wire shape.
 *
 * Two rules carry the semantics. A BLANK value is dropped rather than sent:
 * "All"/empty means the viewer expressed no preference, and an absent key lets
 * each widget keep whatever the plan baked — sending "" would work too (hydrate
 * skips blanks) but would make an unfiltered dashboard indistinguishable from a
 * filtered one on the wire. A BOOLEAN is always sent, including `false`, because
 * unchecking a box that generation baked as `true` is a real change, and `false`
 * is not blank.
 */
export function filterParams(
  specs: readonly FilterSpec[],
  values: Record<string, unknown>
): Record<string, FilterValue> {
  const out: Record<string, FilterValue> = {};
  for (const spec of paramFilters(specs)) {
    const value = values[spec.name];
    if (spec.kind === "boolean") {
      if (typeof value === "boolean") out[spec.name] = value;
      continue;
    }
    if (Array.isArray(value)) {
      const list = value.filter((v): v is string => typeof v === "string");
      if (list.length > 0) out[spec.name] = list;
      continue;
    }
    const text = typeof value === "string" ? value.trim() : "";
    if (text === "") continue;
    // The open-list control above hands back one string; the tool wants the list.
    if (spec.multi) {
      const list = text
        .split(",")
        .map((v) => v.trim())
        .filter((v) => v !== "");
      if (list.length > 0) out[spec.name] = list;
      continue;
    }
    // A numeric dimension goes over as a number; an unparseable entry is dropped
    // rather than sent as NaN or as a string the tool's schema would reject.
    if (spec.kind === "number") {
      const n = Number(text);
      if (Number.isFinite(n)) out[spec.name] = n;
      continue;
    }
    out[spec.name] = text;
  }
  return out;
}

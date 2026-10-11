import { type MessageLike, isLocalizedValue, keyOf, messageOf, withMessage } from "@genui/i18n";
import type { LayoutNode } from "./blueprint.js";
import { type CanonicalDataShape, formatFromUnit } from "./data.js";
import type { FilterSpec } from "./filters.js";
import type { PublicLayoutSchema, UIComponent, View } from "./layout.js";

/**
 * Which text in a dashboard is prose to be translated, and which is a VALUE that
 * must survive byte-for-byte.
 *
 * A generated dashboard's words are written by an LLM at runtime, so they can never
 * appear in a hand-authored catalogue — but they are still the first thing a viewer
 * reads. This module is the single definition of what may be rewritten. Pure and
 * isomorphic: the server projects with it, and it is testable without a database.
 *
 * ── The rule ────────────────────────────────────────────────────────────────
 * Translate what the COMPOSER wrote (titles, prose, labels it invented) and the
 * MEASURE NAMES a reshape script chose (a series' "Revenue", a table's column
 * headers). Never translate what the DATABASE returned: table cells, the category
 * labels on a bar chart, or anything a caller submits back to us.
 *
 * The asymmetry between `series[].label` and `bars[].label` is deliberate and is
 * the crux of it. A timeseries' series label names the MEASURE — "Revenue",
 * "Orders" — and is authored. A bar chart's bar labels are the category axis: they
 * are the DATA, one per row of a group-by — region codes, product names. Same for
 * a table: the column headers are names, the rows are data.
 *
 * ── What is deliberately excluded ───────────────────────────────────────────
 * `options` on a form field, a control-panel field or a filter are the values a
 * viewer picks and we then send BACK — to a tool call, or into a prompt template.
 * Translating them would submit a German string where the backend expects an enum
 * member, so they stay verbatim however tempting they look. Same reasoning keeps
 * `FilterSpec.name` (a tool parameter name) out.
 */

/** Where a string came from, which decides how it may be handled downstream. */
export type TextOrigin =
  /** Written by the composer/agent. Ours, and safe to put in a prompt directly. */
  | "authored"
  /** Derived from tool output — third-party bytes. Must be fenced (ADR 0085). */
  | "data";

export interface TranslatableText {
  text: string;
  origin: TextOrigin;
  /** Where in the UI it appears — the translator's bearings (PRD §13). */
  where?: string;
  /**
   * The message's stable key, where it has one (localization PRD §11).
   *
   * Absent for a bare string, whose own text IS its key — which is how the
   * existing catalogue is keyed, so both forms live in one file.
   */
  key?: string;
}

/** English source text → translated text. Absent keys pass through unchanged. */
export type TranslationMap = Record<string, string>;

/**
 * The visitor a traversal calls for every translatable slot.
 *
 * Collection and application run the SAME traversal with different visitors, which
 * is what stops the two drifting: a field that is collected is necessarily a field
 * that gets rewritten, and a field nobody rewrites is never sent for translation.
 */
export type Visit = (text: string, origin: TextOrigin, at?: Site) => string;

/**
 * What is being visited, for consumers that need more than the text.
 *
 * `where` is a human path — "Dashboard > Revenue KPI > title" — which is what a
 * translator needs in order to judge tone and length (PRD §13 uiLocation). It is
 * carried by the SAME traversal as collection and application, so a slot cannot
 * be translated without also being locatable.
 */
export interface Site {
  key?: string;
  where?: string;
}

/**
 * Visit a slot that may hold either a bare string or a { key, defaultMessage }
 * message, and put the result back in the SAME form.
 *
 * Rewriting only the defaultMessage is what keeps a key attached across
 * translation: the message keeps its identity, so the next extraction still
 * recognises it as the same string rather than minting a new key.
 */
function visitMessage(
  value: MessageLike,
  origin: TextOrigin,
  visit: Visit,
  where?: string
): MessageLike {
  const key = keyOf(value);
  return withMessage(
    value,
    visit(messageOf(value), origin, {
      ...(key !== undefined && { key }),
      ...(where !== undefined && { where }),
    })
  );
}

/**
 * A loom-ui `LocalizedText` (`{ key, fallback }`), the Experience's message. Declared here, not
 * imported, so this module stays free of a runtime dependency on loom-ui.
 */
export interface ExperienceText {
  key: string;
  fallback: string;
}

export function isExperienceText(value: unknown): value is ExperienceText {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as { key?: unknown; fallback?: unknown };
  return typeof v.key === "string" && v.key !== "" && typeof v.fallback === "string";
}

/** Rewrite `value` when it is a non-blank string; otherwise leave it alone. */
function visitOptional(value: unknown, origin: TextOrigin, visit: Visit, where?: string): unknown {
  return typeof value === "string" && value.trim() !== ""
    ? visit(value, origin, where === undefined ? undefined : { where })
    : value;
}

/**
 * The Experience path's `visitOptional`: also rewrites a `{ key, fallback }` text whose fallback is
 * non-blank (the key survives translation, as `visitMessage` keeps a localized value's). A text
 * whose key IS its fallback is the Experience's spelling of a bare string (spec 4.4: a bare string
 * becomes `key = text`), so it is visited as keyless. Opt-in (`walkConfig`'s `experience` flag):
 * the Blueprint path is unchanged and leaves such an object alone.
 */
function visitOptionalExperience(
  value: unknown,
  origin: TextOrigin,
  visit: Visit,
  where?: string
): unknown {
  if (isExperienceText(value) && value.fallback.trim() !== "") {
    const keyed = value.key !== value.fallback;
    const next = visit(value.fallback, origin, {
      ...(keyed && { key: value.key }),
      ...(where !== undefined && { where }),
    });
    return next === value.fallback ? value : { ...value, fallback: next };
  }
  return visitOptional(value, origin, visit, where);
}

type VisitOptional = typeof visitOptional;

// ── Layout traversal ─────────────────────────────────────────────────────────

function walkFormFields(
  fields: unknown,
  visit: Visit,
  where = "Form",
  vo: VisitOptional = visitOptional
): unknown {
  if (!Array.isArray(fields)) return fields;
  return fields.map((f) => {
    if (f === null || typeof f !== "object") return f;
    const field = f as Record<string, unknown>;
    return {
      ...field,
      label: vo(field.label, "authored", visit, `${where} > field label`),
      ...(field.placeholder !== undefined && {
        placeholder: vo(field.placeholder, "authored", visit, `${where} > placeholder`),
      }),
      // `options` and `default` are VALUES the viewer submits back — not prose.
    };
  });
}

export function walkConfig(
  config: Record<string, unknown> | undefined,
  visit: Visit,
  where = "Dashboard",
  experience = false
): typeof config {
  if (config === undefined) return config;
  const vo: VisitOptional = experience ? visitOptionalExperience : visitOptional;
  const next: Record<string, unknown> = { ...config };

  // A note/text_block's inline prose — the composer's own writing.
  if (typeof next.text === "string" || (experience && isExperienceText(next.text)))
    next.text = vo(next.text, "authored", visit, `${where} > text`);

  if (next.form !== null && typeof next.form === "object") {
    const form = next.form as Record<string, unknown>;
    next.form = {
      ...form,
      fields: walkFormFields(form.fields, visit, `${where} > form`, vo),
      ...(form.submitLabel !== undefined && {
        submitLabel: vo(form.submitLabel, "authored", visit, `${where} > submit`),
      }),
    };
  }
  if (next.submit !== null && typeof next.submit === "object") {
    const submit = next.submit as Record<string, unknown>;
    // `promptTemplate` is an instruction sent to the composer, not display text.
    next.submit = {
      ...submit,
      ...(submit.label !== undefined && {
        label: vo(submit.label, "authored", visit, `${where} > submit`),
      }),
    };
  }
  if (next.controls !== null && typeof next.controls === "object") {
    const controls = next.controls as Record<string, unknown>;
    next.controls = {
      ...controls,
      fields: walkFormFields(controls.fields, visit, `${where} > controls`, vo),
      ...(controls.submitLabel !== undefined && {
        submitLabel: vo(controls.submitLabel, "authored", visit, `${where} > controls submit`),
      }),
    };
  }
  if (next.submitLabel !== undefined) {
    next.submitLabel = vo(next.submitLabel, "authored", visit, `${where} > submit`);
  }

  // hiddenColumns / hiddenSeries hold DATA labels and are matched against the
  // hydrated payload by value at render time. They are rewritten with the same map
  // as the data itself so a "hide the Revenue column" projection keeps matching
  // once that column header is translated — miss this and the projection silently
  // stops applying in every locale but English.
  for (const key of ["hiddenColumns", "hiddenSeries"]) {
    const list = next[key];
    if (Array.isArray(list)) {
      next[key] = list.map((v) => (typeof v === "string" ? visit(v, "data") : v));
    }
  }
  return next;
}

function walkFilterSpec(spec: FilterSpec, visit: Visit, where = "Filters"): FilterSpec {
  return {
    ...spec,
    label: visit(spec.label, "authored", { where: `${where} > ${spec.name} label` }),
    ...(spec.description !== undefined && {
      description: visit(spec.description, "authored", {
        where: `${where} > ${spec.name} description`,
      }),
    }),
    // `name` is a tool parameter and `options` are its accepted values: both go
    // back on the wire, so neither is translatable.
  };
}

function walkComponent(component: UIComponent, visit: Visit, where = "Dashboard"): UIComponent {
  return {
    ...component,
    ...(component.title !== undefined && {
      title: visitMessage(component.title, "authored", visit, `${where} > title`),
    }),
    ...(component.config !== undefined && {
      config: walkConfig(component.config, visit, where) as Record<string, unknown>,
    }),
  };
}

function walkView(view: View, visit: Visit): View {
  return view.title === undefined
    ? view
    : { ...view, title: visitMessage(view.title, "authored", visit, `View ${view.id} > title`) };
}

/** Rewrite every translatable slot in a layout. Returns a new object; never mutates. */
export function walkLayout(layout: PublicLayoutSchema, visit: Visit): PublicLayoutSchema {
  return {
    ...layout,
    title: visitMessage(layout.title, "authored", visit, "Dashboard > title"),
    components: layout.components.map((c) =>
      walkComponent(c, visit, `Dashboard > ${messageOf(c.title ?? c.id)}`)
    ),
    ...(layout.views !== undefined && { views: layout.views.map((v) => walkView(v, visit)) }),
    ...(layout.filters !== undefined && {
      filters: {
        dashboard: layout.filters.dashboard.map((f) =>
          walkFilterSpec(f, visit, "Dashboard filters")
        ),
        byComponent: Object.fromEntries(
          Object.entries(layout.filters.byComponent).map(([id, specs]) => [
            id,
            specs.map((f) => walkFilterSpec(f, visit, `Widget ${id} filters`)),
          ])
        ),
      },
    }),
  };
}

// ── Blueprint traversal (the authoring representation) ───────────────────────

/**
 * The same projection over an authoring blueprint's node tree.
 *
 * A blueprint is a container/slot tree with text living in each widget's `props`,
 * not the flat `PublicLayoutSchema` the studio serves — so it needs its own walk.
 * It is the SAVED artifact, which makes this the path that matters most: a
 * blueprint written months ago in English renders in a new language because the
 * translation happens here, on the way out, and never touches the stored tree. Its
 * content-addressed versionHash is the same byte-for-byte in every locale.
 */
export function walkBlueprintLayout<T extends LayoutNode>(
  node: T,
  visit: Visit,
  where = "Blueprint"
): T {
  if (node.kind === "container") {
    return {
      ...node,
      children: node.children.map((c) => walkBlueprintLayout(c, visit, where)),
    };
  }
  // Named by the widget's own title where it has one, so a translator reads
  // "Blueprint > Revenue > title" rather than a node id they cannot place.
  const label =
    typeof node.props.title === "string" && node.props.title.trim() !== ""
      ? node.props.title
      : node.component.name;
  const at = `${where} > ${label}`;
  // `props.title` is the widget's title here, where the studio representation
  // keeps it as a sibling of `config`; the rest of the prop bag shares the same
  // vocabulary (text, form, controls) and so the same walk.
  const props = walkConfig(node.props, visit, at) as Record<string, unknown>;
  return {
    ...node,
    props: {
      ...props,
      ...(typeof props.title === "string" && {
        title: visitOptional(props.title, "authored", visit, `${at} > title`),
      }),
    },
  };
}

export function collectBlueprintText(root: LayoutNode): TranslatableText[] {
  const { visit, result } = collector();
  walkBlueprintLayout(root, visit);
  return result();
}

export function applyBlueprintText<T extends LayoutNode>(root: T, map: TranslationMap): T {
  return walkBlueprintLayout(root, applier(map));
}

/**
 * Collapse every message in a layout to plain source text.
 *
 * Applied on the way OUT, so the wire never carries a { key, defaultMessage }
 * object. Two reasons that matters. A key is an internal name and must never
 * reach a reader (PRD Invariant 4), and every client that renders a title —
 * the studio, the TUI, the Slack renderer, the MCP payload, generated code —
 * would otherwise each need to understand the structured form, which is exactly
 * the kind of requirement that gets missed in one place and ships
 * "[object Object]".
 */
export function flattenLayoutMessages<T extends PublicLayoutSchema>(layout: T): T {
  // Returns the SAME object when there is nothing structured to collapse, which
  // is every layout written before keys existed. So the guarantee costs nothing
  // on the common path, and English stays a true no-op.
  if (!hasStructuredMessage(layout)) return layout;
  return {
    ...layout,
    title: messageOf(layout.title),
    components: layout.components.map((c) =>
      c.title === undefined ? c : { ...c, title: messageOf(c.title) }
    ),
    ...(layout.views !== undefined && {
      views: layout.views.map((v) =>
        v.title === undefined ? v : { ...v, title: messageOf(v.title) }
      ),
    }),
  };
}

function hasStructuredMessage(layout: PublicLayoutSchema): boolean {
  return (
    isLocalizedValue(layout.title) ||
    layout.components.some((c) => isLocalizedValue(c.title)) ||
    (layout.views ?? []).some((v) => isLocalizedValue(v.title))
  );
}

// ── Hydrated-data traversal ──────────────────────────────────────────────────

/** Rewrite the measure names in one canonical shape. Values stay verbatim. */
export function walkData(shape: CanonicalDataShape, visit: Visit): CanonicalDataShape {
  switch (shape.type) {
    case "timeseries":
      return {
        ...shape,
        series: shape.series.map((s) => ({
          ...s,
          label: visit(s.label, "data"),
          ...visitUnit(s.unit, visit),
        })),
      };
    case "table":
      // Headers name the columns; `rows` is the data and is never touched. A
      // column's `format` says what its cells MEAN and is not language, so it
      // rides along untranslated.
      return {
        ...shape,
        columns: shape.columns.map((c) =>
          typeof c === "string" ? visit(c, "data") : { ...c, label: visit(c.label, "data") }
        ),
      };
    case "metric":
      return {
        ...shape,
        ...(shape.label !== undefined && { label: visit(shape.label, "data") }),
        ...visitUnit(shape.unit, visit),
      };
    case "bars":
      // `bars[].label` is the category axis — the group-by values themselves.
      return { ...shape, ...visitUnit(shape.unit, visit) };
    case "status":
      return {
        ...shape,
        headline: visit(shape.headline, "data"),
        ...(shape.detail !== undefined && { detail: visit(shape.detail, "data") }),
      };
  }
}

/**
 * A legacy `unit` suffix, translated only when it is actually a word.
 *
 * "$" and "%" are notation, not language: a translator handed "$" has nothing to
 * do with it, and the right German rendering of a dollar amount comes from
 * `Intl.NumberFormat`, not from a substituted glyph. Those two now resolve to a
 * SemanticFormat instead (see `formatFromUnit`). Anything else — "req/s", "seats"
 * — is a word someone wrote, so it still goes to the catalogue.
 */
function visitUnit(unit: string | undefined, visit: Visit): { unit?: string } {
  if (unit === undefined) return {};
  if (formatFromUnit(unit) !== undefined) return { unit };
  return { unit: visit(unit, "data") };
}

// ── Collect / apply, both built on the traversals above ──────────────────────

/** A visitor that records what it sees and changes nothing. */
export function collector(): { visit: Visit; result: () => TranslatableText[] } {
  // First-encounter order, so a batch sent for translation reads top-to-bottom the
  // way the page does — which is also the order a reviewer would expect.
  const seen = new Map<string, { origin: TextOrigin; key?: string; where?: string }>();
  const visit: Visit = (text, origin, at) => {
    const previous = seen.get(text);
    // A string seen from BOTH sources is treated as data: origin decides whether it
    // must be fenced before reaching a model, and that has to fail safe.
    if (previous === undefined || (previous.origin === "authored" && origin === "data")) {
      seen.set(text, {
        origin,
        ...(at?.key !== undefined && { key: at.key }),
        ...(at?.where !== undefined && { where: at.where }),
      });
      return text;
    }
    // The same words carrying more information somewhere else: keep it. A key and
    // a location are each strictly more than the bare text.
    if (previous.key === undefined && at?.key !== undefined) previous.key = at.key;
    if (previous.where === undefined && at?.where !== undefined) previous.where = at.where;
    return text;
  };
  return {
    visit,
    result: () =>
      [...seen].map(([text, meta]) => ({
        text,
        origin: meta.origin,
        ...(meta.key !== undefined && { key: meta.key }),
        ...(meta.where !== undefined && { where: meta.where }),
      })),
  };
}

/**
 * A visitor that substitutes from a map, passing untranslated text through.
 *
 * A message with a key is looked up by that key FIRST, then by its English text.
 * That ordering is what lets keys be adopted incrementally: a catalogue entry
 * under the key wins where one exists, and everything else keeps resolving
 * through the English-keyed entries that are already shipped.
 */
export function applier(map: TranslationMap): Visit {
  return (text, _origin, at) => {
    const hit = (at?.key !== undefined ? map[at.key] : undefined) ?? map[text];
    return typeof hit === "string" && hit !== "" ? hit : text;
  };
}

/**
 * Merge several collections into one deduplicated list, in first-encounter order.
 *
 * A string seen from BOTH provenances is kept as `data`, for the same reason the
 * collector does it: origin decides whether text must be fenced before reaching a
 * model, and that has to fail safe.
 *
 * Used wherever more than one collection is translated as a unit — a page's layout
 * plus its hydrated data, or an entire estate's worth of artifacts in one batch.
 */
export function mergeTranslatable(
  ...lists: readonly (readonly TranslatableText[])[]
): TranslatableText[] {
  const seen = new Map<string, TranslatableText>();
  for (const list of lists) {
    for (const item of list) {
      const previous = seen.get(item.text);
      if (previous === undefined || (previous.origin === "authored" && item.origin === "data")) {
        seen.set(item.text, item);
      }
    }
  }
  return [...seen.values()];
}

/** Every translatable string in a layout, deduped, in reading order. */
export function collectLayoutText(layout: PublicLayoutSchema): TranslatableText[] {
  const { visit, result } = collector();
  walkLayout(layout, visit);
  return result();
}

/** Every translatable string across a hydration payload, deduped. */
export function collectDataText(
  data: Record<string, CanonicalDataShape | undefined>
): TranslatableText[] {
  const { visit, result } = collector();
  for (const shape of Object.values(data)) if (shape !== undefined) walkData(shape, visit);
  return result();
}

export function applyLayoutText(
  layout: PublicLayoutSchema,
  map: TranslationMap
): PublicLayoutSchema {
  return walkLayout(layout, applier(map));
}

export function applyDataText<T extends Record<string, CanonicalDataShape | undefined>>(
  data: T,
  map: TranslationMap
): T {
  const visit = applier(map);
  return Object.fromEntries(
    Object.entries(data).map(([handle, shape]) => [
      handle,
      shape === undefined ? shape : walkData(shape, visit),
    ])
  ) as T;
}

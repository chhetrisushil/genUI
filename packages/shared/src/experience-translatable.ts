import type { ContainerNode, ExperienceNode, SemanticNode } from "@loom-ui/core";
import {
  type TranslatableText,
  type TranslationMap,
  type Visit,
  applier,
  collector,
  isExperienceText,
  walkConfig,
} from "./translatable.js";

// ── The translatable-text traversal over an Experience (6.2 / A4a) ───────────
//
// The authoring Blueprint's `walkBlueprintLayout`, retyped for loom-ui's `ExperienceNode` tree.
// Same rule, same visitors: collection and application run ONE traversal, so a slot that is
// collected is necessarily a slot that is rewritten.
//
// What changed with the model, and nothing else:
//   - the title of a widget is its `label` (a `LocalizedText`), not `props.title`; a container's is
//     its `title`;
//   - a message is `{ key, fallback }`. A text whose key IS its fallback is the Experience's
//     spelling of a bare string (spec 4.4), so it is visited KEYLESS: a catalogue keyed by a
//     minted key (`widget.revenue`) or by the English still resolves it, exactly as before;
//   - a prop that is itself a `{ key, fallback }` text is a message wherever it sits (the
//     catalogue's `textProps`), not only under the names `walkConfig` knows.
//
// A keyed message keeps its key through translation (only the fallback is rewritten), and so does a
// bare one: translating "Revenue" gives `{ key: "Revenue", fallback: "Umsatz" }`, whose key is the
// message's identity, the same way `withMessage` keeps a localized value's.

/** Top-level prop names `walkConfig` already handles; any OTHER prop holding a text is visited here. */
const WALKED_PROPS = new Set([
  "text",
  "form",
  "submit",
  "controls",
  "submitLabel",
  "hiddenColumns",
  "hiddenSeries",
]);

function visitText(
  value: { key: string; fallback: string },
  visit: Visit,
  where: string
): { key: string; fallback: string } {
  if (value.fallback.trim() === "") return value;
  const keyed = value.key !== value.fallback;
  const next = visit(value.fallback, "authored", { ...(keyed && { key: value.key }), where });
  return next === value.fallback ? value : { ...value, fallback: next };
}

function walkSemantic(node: SemanticNode, visit: Visit, where: string): SemanticNode {
  // Named by the node's own label where it has one, so a translator reads
  // "Blueprint > Revenue > title" rather than a node id they cannot place.
  const label = node.label?.fallback.trim() ? node.label.fallback : node.type;
  const at = `${where} > ${label}`;
  const walked = walkConfig(node.props, visit, at, true) as Record<string, unknown>;
  const props: Record<string, unknown> = { ...walked };
  for (const [k, v] of Object.entries(walked)) {
    if (!WALKED_PROPS.has(k) && isExperienceText(v)) props[k] = visitText(v, visit, `${at} > ${k}`);
  }
  return {
    ...node,
    props,
    ...(node.label !== undefined && { label: visitText(node.label, visit, `${at} > title`) }),
  };
}

/** Rewrite every translatable slot in an Experience tree. Returns a new tree; never mutates. */
export function walkExperienceText<T extends ExperienceNode>(
  node: T,
  visit: Visit,
  where = "Blueprint"
): T {
  if (node.kind === "container") {
    const c = node as ContainerNode;
    const title =
      c.title === undefined
        ? undefined
        : visitText(c.title, visit, `${where} > ${c.title.fallback} > title`);
    return {
      ...c,
      ...(title !== undefined && { title }),
      children: c.children.map((child) => walkExperienceText(child, visit, where)),
    } as T;
  }
  return walkSemantic(node as SemanticNode, visit, where) as T;
}

/** Every translatable string in an Experience, deduped, in first-encounter order. */
export function collectExperienceText(root: ExperienceNode): TranslatableText[] {
  const { visit, result } = collector();
  walkExperienceText(root, visit);
  return result();
}

export function applyExperienceText<T extends ExperienceNode>(root: T, map: TranslationMap): T {
  return walkExperienceText(root, applier(map));
}

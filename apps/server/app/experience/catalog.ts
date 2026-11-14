import {
  type KindContract,
  type SemanticCatalog,
  type SemanticEntry,
  defineSemanticCatalog,
} from "@loomwork/ui-core";
import { type CatalogueEntry, widgetsFor } from "../compose/catalogue";

// ── genUI's widget registry as a loom-ui semantic catalogue ──────────────────
// One entry per registered widget type (built-ins + the owner's own components), at one
// version. Each resolves on `web` and `terminal` to a loom-ui FRAMEWORK kind (or a genUI kind
// for the static interactive widgets) with genUI's OWN contract — loom-ui's
// `frameworkKindContracts` are the default an app copies; genUI adds the chrome props its
// widget-frame reads off the compiled widget (`role`, the display projections) and, on the
// embedded kinds, the `data` a static user component carries inline. loom-ui admits a wider
// contract for any kind outside loom's builtin catalogue as long as every entry resolving to
// that kind declares the same one (`loomCatalogFor`: `kind-contract-conflict`).

export const TYPE_VERSION = "1.0.0";
export const GENUI_FORM_KIND = "GenuiForm";
export const GENUI_CONTROLS_KIND = "GenuiControls";
/** Props every genUI widget may carry for its frame chrome (never rendered by an lu-* element). */
export const GENUI_CHROME_PROPS = ["role"] as const;

/** A kind's own props plus genUI's chrome props — every contract derives them from one list. */
const withChrome = (...own: string[]): string[] => [...own, ...GENUI_CHROME_PROPS];

const CONTRACT_BY_SHAPE: Readonly<Record<string, KindContract>> = {
  timeseries: {
    kind: "TimeSeries",
    props: withChrome("unit", "format", "hiddenSeries"),
    binding: "required",
  },
  bars: {
    kind: "BarChart",
    props: withChrome("unit", "format", "hiddenSeries"),
    binding: "required",
  },
  metric: { kind: "Kpi", props: withChrome("unit", "format"), binding: "required" },
  table: { kind: "Table", props: withChrome("hiddenColumns"), binding: "required" },
  status: { kind: "StatusCard", props: withChrome(), binding: "required" },
};
const NOTE: KindContract = { kind: "Note", props: withChrome("text"), binding: "none" };
// `text` on every kind a HANDLE-LESS legacy component can be: every legacy reader (web
// widget-frame, TUI WidgetFrame, renderer-terminal, the MCP payload) draws a handle-less
// component's `config.text` whatever its type, so a form, a control panel or a static user
// component may carry it. genUI's OWN contracts, never loom-ui's framework ones.
const FORM: KindContract = {
  kind: GENUI_FORM_KIND,
  props: withChrome("form", "submit", "text"),
  binding: "none",
};
const CONTROLS: KindContract = {
  kind: GENUI_CONTROLS_KIND,
  props: withChrome("controls", "submitLabel", "text"),
  binding: "none",
};
// A user component draws through loom-ui's embedded kinds. `data` is a STATIC component's
// inline data (`config.a2uiData`); a data-bound one gets its value through the binding, so
// the binding is `optional` on the kind and the ENTRY decides (required for a shape, none for
// static) — "optional absorbs either neighbour" (loom-ui loomCatalog.ts).
const A2UI: KindContract = {
  kind: "A2UIView",
  props: withChrome("view", "data", "text"),
  binding: "optional",
};
const SANDBOX: KindContract = {
  kind: "SandboxView",
  props: withChrome("code", "data", "text"),
  binding: "optional",
};

/** The contract for a canonical shape — own keys only, so `"constructor"` is not a shape. */
const shapeContract = (shape: string): KindContract | undefined =>
  Object.hasOwn(CONTRACT_BY_SHAPE, shape) ? CONTRACT_BY_SHAPE[shape] : undefined;

/** The loom-ui kind a canonical shape renders as (undefined for a shape with no kind). */
export function kindForShape(shape: string): string | undefined {
  return shapeContract(shape)?.kind;
}

const both = (c: KindContract): SemanticEntry["surfaces"] => ({ web: c, terminal: c });

function contractFor(entry: CatalogueEntry): KindContract {
  if (entry.render !== undefined) return entry.render.kind === "declarative" ? A2UI : SANDBOX;
  if (entry.type === "form") return FORM;
  if (entry.type === "controls") return CONTROLS;
  if (entry.static) return NOTE;
  const c = shapeContract(entry.canonicalShape);
  if (c === undefined)
    throw new Error(
      `widget "${entry.type}" has no loom-ui kind for shape "${entry.canonicalShape}"`
    );
  return c;
}

function entryFor(entry: CatalogueEntry): SemanticEntry {
  const contract = contractFor(entry);
  return {
    name: entry.type,
    version: TYPE_VERSION,
    // The entry's props are exactly the kind's: what genUI stores on a node is what the
    // compiled widget may carry, so a legacy `config` key outside this list is reported at
    // convert time (`undeclared-prop`) rather than smuggled into the Blueprint.
    props: [...(contract.props ?? [])],
    binding: entry.static ? "none" : "required",
    // Wherever `text` is a prop it is display text (a LocalizedText the compile localizes).
    ...(contract.props?.includes("text") && { textProps: ["text"] }),
    surfaces: both(contract),
  };
}

/** Built-ins plus the owner's components (undefined ⇒ built-ins only). A NEW object per call. */
export function catalogFor(ownerId: string | undefined): SemanticCatalog {
  return defineSemanticCatalog({
    id: ownerId === undefined ? "genui.widgets.v1" : `genui.widgets.v1/${ownerId}`,
    entries: widgetsFor(ownerId).map(entryFor),
  });
}

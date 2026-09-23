import {
  type KindContract,
  type SemanticCatalog,
  type SemanticEntry,
  defineSemanticCatalog,
} from "@loom-ui/core";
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

const CONTRACT_BY_SHAPE: Readonly<Record<string, KindContract>> = {
  timeseries: {
    kind: "TimeSeries",
    props: ["unit", "format", "role", "hiddenSeries"],
    binding: "required",
  },
  bars: {
    kind: "BarChart",
    props: ["unit", "format", "role", "hiddenSeries"],
    binding: "required",
  },
  metric: { kind: "Kpi", props: ["unit", "format", "role"], binding: "required" },
  table: { kind: "Table", props: ["role", "hiddenColumns"], binding: "required" },
  status: { kind: "StatusCard", props: ["role"], binding: "required" },
};
const NOTE: KindContract = { kind: "Note", props: ["text", "role"], binding: "none" };
const FORM: KindContract = {
  kind: GENUI_FORM_KIND,
  props: ["form", "submit", "role"],
  binding: "none",
};
const CONTROLS: KindContract = {
  kind: GENUI_CONTROLS_KIND,
  props: ["controls", "submitLabel", "role"],
  binding: "none",
};
// A user component draws through loom-ui's embedded kinds. `data` is a STATIC component's
// inline data (`config.a2uiData`); a data-bound one gets its value through the binding, so
// the binding is `optional` on the kind and the ENTRY decides (required for a shape, none for
// static) — "optional absorbs either neighbour" (loom-ui loomCatalog.ts).
const A2UI: KindContract = {
  kind: "A2UIView",
  props: ["view", "data", "role"],
  binding: "optional",
};
const SANDBOX: KindContract = {
  kind: "SandboxView",
  props: ["code", "data", "role"],
  binding: "optional",
};

/** The loom-ui kind a canonical shape renders as. */
export function kindForShape(shape: string): string | undefined {
  return CONTRACT_BY_SHAPE[shape]?.kind;
}

const both = (c: KindContract): SemanticEntry["surfaces"] => ({ web: c, terminal: c });

function contractFor(entry: CatalogueEntry): KindContract {
  if (entry.render !== undefined) return entry.render.kind === "declarative" ? A2UI : SANDBOX;
  if (entry.type === "form") return FORM;
  if (entry.type === "controls") return CONTROLS;
  if (entry.static) return NOTE;
  const c = CONTRACT_BY_SHAPE[entry.canonicalShape];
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
    ...(contract.kind === "Note" && { textProps: ["text"] }),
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

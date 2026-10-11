import { type Finding, type MCPToolNode, ProviderSpec } from "@loom-ui/core";
import { contentAddress } from "@loom/plugin-content";
import { DEFAULT_BUILTIN_TYPE, builtinKey } from "../../../authoring/provider";
import { hasBuiltin } from "../../../experience/reshapers";
// apps/server/app/store/migrations/legacy/provider.ts
// FROZEN (6.3 E1): the A1 provider converter, moved out of `authoring/` with the proof machinery. Never extend.
import type {
  LegacyBlueprint,
  LegacyLayoutNode,
  LegacyMCPToolNode,
  LegacyProviderSpec,
} from "./model";
import { walkLegacy } from "./model";

// ── authoring ProviderSpec ↔ loom-ui ProviderSpec ────────────────────────────
// Old runtime semantics (`services/hydrate.ts`), which this mirrors and does NOT improve on:
//  - the reshaper is chosen by `scriptRef` EMPTINESS, never by `engine`: non-empty ⇒ a sandbox
//    script (the SOURCE, inline); empty ⇒ the built-in reshaper keyed by the TERMINAL tool (the
//    last step of the topo-sorted graph) and the component type of the widget the handle feeds
//    (default `metric_card` when nothing is bound).
//  - So `{engine: JSONPath, scriptRef: ""}` means "built-in", which loom-ui spells
//    `{Named, "<tool>|<type>"}` (loom-ui's JSONPath `""` means "the whole output": a different
//    meaning). An inline source becomes `QuickJS` + the CONTENT ADDRESS of the source.
//  - `outputShapeHash === ""` ⇒ `outputCheck: "contract"` (authoring always writes ""); a non-empty
//    hash stays a shape check.
// `engine` is therefore normalised to the meaning the runtime gave it (a `warn`).

const err = (code: string, message: string, nodeId?: string): Finding => ({
  code,
  severity: "error",
  message,
  ...(nodeId !== undefined && { nodeId }),
});
const warn = (code: string, message: string): Finding => ({ code, severity: "warn", message });

/** The old interpreter's `topoSort` (deps first, cycle-guarded, missing deps skipped); the terminal step is its last. */
export function topoOrder(nodes: readonly LegacyMCPToolNode[]): LegacyMCPToolNode[] {
  const byId = new Map(nodes.map((n) => [n.stepId, n]));
  const state = new Map<string, 0 | 1 | 2>();
  const out: LegacyMCPToolNode[] = [];
  const visit = (id: string): void => {
    if (state.get(id) === 2 || state.get(id) === 1) return;
    state.set(id, 1);
    const node = byId.get(id);
    if (node) {
      for (const dep of node.dependsOn) if (byId.has(dep)) visit(dep);
      out.push(node);
    }
    state.set(id, 2);
  };
  for (const n of nodes) visit(n.stepId);
  return out;
}

/** handle → the distinct component types of the widgets that bind it, in tree-walk order. */
export function typesByHandle(layout: LegacyLayoutNode): Map<string, string[]> {
  const out = new Map<string, string[]>();
  walkLegacy(layout, (n) => {
    if (n.kind !== "widget" || n.binding === undefined) return;
    const list = out.get(n.binding.opaqueHandle) ?? [];
    if (!list.includes(n.component.name)) list.push(n.component.name);
    out.set(n.binding.opaqueHandle, list);
  });
  return out;
}

export interface ProviderOutcome {
  /** Absent when the provider cannot be expressed (unpinned step, invalid shape). */
  spec?: ProviderSpec;
  findings: Finding[];
  /** The inline QuickJS source this provider carries, with its content address (the caller persists the blob). */
  script?: { address: string; source: string };
}

const sourceAddress = (source: string): string => contentAddress(new TextEncoder().encode(source));

function stepOf(s: LegacyMCPToolNode): MCPToolNode {
  return {
    stepId: s.stepId,
    toolName: s.toolName,
    toolVersion: s.toolVersion,
    toolSchemaHash: s.toolSchemaHash,
    arguments: s.arguments,
    dependsOn: s.dependsOn,
    idempotent: s.idempotent,
  };
}

/** One provider, given the component types of the widgets that bind its handle. Never throws. */
export function convertProvider(
  handle: string,
  spec: LegacyProviderSpec,
  types: readonly string[]
): ProviderOutcome {
  const findings: Finding[] = [];
  if (spec.opaqueHandle !== handle)
    findings.push(
      err(
        "provider-handle-mismatch",
        `provider keyed "${handle}" declares opaqueHandle "${spec.opaqueHandle}"; the key is used`
      )
    );
  const unpinned = spec.executionGraph.find((s) => s.toolSchemaHash === "");
  if (unpinned !== undefined) {
    findings.push(
      err(
        "schema-unpinned",
        `provider "${handle}": step "${unpinned.stepId}" (${unpinned.toolName}) has no schema pin, and a pin is never invented`
      )
    );
    return { findings };
  }
  const isScript = spec.reshaping.scriptRef !== "";
  if (isScript && spec.reshaping.engine !== "QuickJS")
    findings.push(
      warn(
        "reshaping-engine-normalized",
        `provider "${handle}": engine ${spec.reshaping.engine} with a non-empty scriptRef ran as a script; recorded as QuickJS`
      )
    );
  if (!isScript && spec.reshaping.engine !== "JSONPath")
    findings.push(
      warn(
        "reshaping-engine-normalized",
        `provider "${handle}": engine ${spec.reshaping.engine} with an empty scriptRef ran the built-in reshaper; recorded as Named`
      )
    );
  let reshaping: ProviderSpec["reshaping"];
  let script: ProviderOutcome["script"];
  if (isScript) {
    const source = spec.reshaping.scriptRef;
    const address = sourceAddress(source);
    reshaping = { engine: "QuickJS", scriptRef: address };
    script = { address, source };
  } else {
    const terminal = topoOrder(spec.executionGraph).at(-1);
    const type = types[0] ?? DEFAULT_BUILTIN_TYPE;
    if (types.length > 1)
      findings.push(
        err(
          "ambiguous-reshaper-type",
          `provider "${handle}": its widgets are of different types (${types.join(", ")}), so the built-in reshaper is ambiguous`
        )
      );
    if (terminal === undefined)
      findings.push(err("no-terminal-step", `provider "${handle}" has no steps to reshape`));
    // An UNBOUND handle is inert in the old runtime (only bound handles hydrate), so a missing
    // built-in is an error only once a widget binds it; the key follows the widget thereafter.
    else if (types.length > 0 && !hasBuiltin(terminal.toolName, type))
      findings.push(
        err(
          "no-builtin-reshaper",
          `provider "${handle}": no built-in reshaper for ${terminal.toolName} → ${type} and no script`
        )
      );
    reshaping = { engine: "Named", scriptRef: builtinKey(terminal?.toolName ?? "", type) };
  }
  const contract = spec.outputShapeHash === "";
  const out: ProviderSpec = {
    handle,
    executionGraph: spec.executionGraph.map(stepOf),
    reshaping,
    outputShapeHash: spec.outputShapeHash,
    ...(contract && { outputCheck: "contract" as const }),
    cachePolicy: { ttlSeconds: spec.cachePolicy.ttlSeconds, scope: spec.cachePolicy.scope },
  };
  const parsed = ProviderSpec.safeParse(out);
  if (!parsed.success) {
    findings.push(
      err(
        "invalid-provider",
        `provider "${handle}": ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`
      )
    );
    return { findings };
  }
  return { spec: out, findings, ...(script !== undefined && { script }) };
}

/** Every provider of a blueprint, converted against ITS widgets' types. */
export function convertProviders(
  bp: Pick<LegacyBlueprint, "layout" | "providers">
): Map<string, ProviderOutcome> {
  const types = typesByHandle(bp.layout);
  const out = new Map<string, ProviderOutcome>();
  for (const [handle, spec] of Object.entries(bp.providers))
    out.set(handle, convertProvider(handle, spec, types.get(handle) ?? []));
  return out;
}

/** loom-ui → authoring provider (the proof / tests only). `source` resolves a QuickJS content address to its source. */
export function providerBack(
  spec: ProviderSpec,
  source: (address: string) => string | undefined
): { spec?: LegacyProviderSpec; findings: Finding[] } {
  const findings: Finding[] = [];
  for (const s of spec.executionGraph)
    if (s.kind !== undefined || s.overridable !== undefined)
      findings.push(
        err(
          "step-not-representable",
          `provider "${spec.handle}": step "${s.stepId}" carries kind/overridable, which an authoring provider cannot hold`
        )
      );
  let reshaping: LegacyProviderSpec["reshaping"];
  if (spec.reshaping.engine === "Named") reshaping = { engine: "JSONPath", scriptRef: "" };
  else if (spec.reshaping.engine === "QuickJS") {
    const src = source(spec.reshaping.scriptRef);
    if (src === undefined) {
      findings.push(
        err(
          "script-missing",
          `provider "${spec.handle}": no source for script ${spec.reshaping.scriptRef}`
        )
      );
      return { findings };
    }
    reshaping = { engine: "QuickJS", scriptRef: src };
  } else {
    findings.push(
      err(
        "reshaping-not-representable",
        `provider "${spec.handle}": a JSONPath reshaper is not an authoring reshaper`
      )
    );
    return { findings };
  }
  if (findings.length > 0) return { findings };
  return {
    spec: {
      opaqueHandle: spec.handle,
      executionGraph: spec.executionGraph.map((s) => ({
        stepId: s.stepId,
        toolName: s.toolName,
        toolVersion: s.toolVersion,
        toolSchemaHash: s.toolSchemaHash,
        arguments: s.arguments,
        dependsOn: s.dependsOn,
        idempotent: s.idempotent,
      })),
      reshaping,
      outputShapeHash: spec.outputCheck === "contract" ? "" : spec.outputShapeHash,
      cachePolicy: spec.cachePolicy,
    },
    findings,
  };
}

// ── The widget kinds the deployed client can draw (slice 6.2 / A4b) ──────────
// Presubmit's renderer-coverage check (the replacement of the vocabulary floor, U7) asks whether
// the DEPLOYED renderer registry holds the kind a node resolves to. The registry lives in the web
// bundle (`apps/web/src/studio/genui-registry.ts`: loom-ui's `lu-*` kinds plus genUI's frame kinds);
// the server cannot import it, so the set is mirrored here and a unit test
// (`deployedKinds.test.ts`) fails when the two drift.
export const DEPLOYED_RENDERER_KINDS: ReadonlySet<string> = new Set([
  "TimeSeries",
  "BarChart",
  "Kpi",
  "Table",
  "StatusCard",
  "Note",
  "A2UIView",
  "SandboxView",
  "GenuiForm",
  "GenuiControls",
]);

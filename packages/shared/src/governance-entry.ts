// The SERVER-ONLY entry for the Experience governance family: `@genui/shared/governance`.
//
// These modules take VALUE imports from the `@loomwork/ui-core` main entry (`walk`, `resolveSurface`,
// `providerGraphFindings`, `keyConflicts`), whose dist reaches `node:crypto`. They are therefore NOT
// in the root barrel: a browser bundle that imports `@genui/shared` must not pull them in
// (`rootBarrel.test.ts` enforces it). A server, test or CLI caller imports this subpath. The report
// vocabulary (`CheckResult`, `verdictOf`, `canonicalReport`) is in the root barrel (`presubmit.ts`).
export * from "./governance.js";
export * from "./governance-localization.js";
export * from "./localization-merge.js";

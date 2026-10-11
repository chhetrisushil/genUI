// The SERVER-ONLY entry for the Experience governance family: `@genui/shared/experience-governance`.
//
// These modules take VALUE imports from the `@loom-ui/core` main entry (`walk`, `resolveSurface`,
// `providerGraphFindings`, `keyConflicts`), whose dist reaches `node:crypto`. They are therefore NOT
// in the root barrel: a browser bundle that imports `@genui/shared` must not pull them in
// (`rootBarrel.test.ts` enforces it). A server, test or CLI caller imports this subpath.
export * from "./experience-governance.js";
export * from "./experience-governance-localization.js";
export * from "./experience-localization-merge.js";

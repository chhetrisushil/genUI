// apps/server/app/authoring/index.ts — the A1 surface (pure; no runtime caller yet).
export { authoringCatalogFor } from "./catalog";
export {
  type ConvertOptions,
  type ForwardContext,
  type ForwardResult,
  type LegacySidecar,
  type OpsResult,
  blockingFindings,
  blueprintToExperience,
  opToOperations,
} from "./forward";
export { UNTITLED_OBJECTIVE, familyRootTitle, synthesizeIntent } from "./intent";
export type { DroppedParams } from "./nodes";
export {
  type OrderKeyRemap,
  buildOrderKeyRemap,
  isValidOrderKey,
  layoutOrderKeys,
  operationOrderKeys,
} from "./orderKeys";
export { experienceToBlueprint, invertRemap } from "./reverse";
export { NORMALISATIONS, canonBlueprint, proveIdentity } from "./roundtrip";

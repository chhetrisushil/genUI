import type { Experience } from "@loom-ui/core";
import { canonicalJson } from "@loom/core";

// ── One byte layout per Experience ───────────────────────────────────────────
// `versionHash` is minted over `canonicalJson` (keys sorted at every depth), so it does not
// depend on key order. The CONTENT ADDRESS does: loom's `encodeValue` is a plain `JSON.stringify`,
// and a record's keys (props, providers, step arguments) keep the order they arrived in. An
// Experience that has been through a JSONB column (the event log, where a flow's output lives)
// comes back with its keys reordered, so the same version stored from the flow's output and from
// the flow's own object would sit at two addresses — and `EXPERIENCE_COMPOSED`'s `ref` (computed
// in the flow) would name a blob the checkpoint writer never put. Both sides therefore lay the
// Experience out canonically before they seal and encode it.

/** `exp` with its keys in canonical (sorted) order at every depth; arrays keep their order. */
export function canonicalExperience(exp: Experience): Experience {
  return JSON.parse(canonicalJson(exp)) as Experience;
}

// apps/server/app/experience/reshapers.ts
import { type ReshaperRegistry, defineReshapers } from "@loom-ui/hydration";
import { builtinReshapers } from "../compose/reshapers";

/** genUI's eight built-in `(tool, widgetType)` reshapers as loom-ui `Named` reshapers, keyed `<tool>|<widgetType>` (the `scriptRef` a `Named` provider carries). Their output keeps the `type` discriminator: loom-ui's value contracts are non-strict, and the legacy readers switch on it. */
export const namedReshapers: ReshaperRegistry = defineReshapers(builtinReshapers());

export const NAMED_RESHAPER_KEYS: readonly string[] = Object.keys(builtinReshapers()).sort();

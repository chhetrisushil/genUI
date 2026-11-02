import { flowModules } from "./loom.gen";

/**
 * The flow ids genUI registers (what `EffectContext.workflowId` carries, and so what a workflow-scoped
 * kill switch matches). Read from the same generated module list `defineConfig` receives, so it cannot
 * drift from the composition. Used to refuse a stop naming a flow that does not exist: a typo would
 * otherwise be accepted, listed, and stop nothing.
 */
export const KNOWN_FLOW_IDS: readonly string[] = [
  ...new Set(
    flowModules.flatMap((mod) =>
      Object.values(mod as Record<string, unknown>).flatMap((v) => {
        const id = (v as { definition?: { id?: unknown } } | null)?.definition?.id;
        return typeof id === "string" ? [id] : [];
      })
    )
  ),
].sort();

// apps/server/app/authoring/provider.ts
// The built-in reshaper's registration key: `<terminal tool>|<component type>`. The runtime
// (`services/hydrate.ts`) registers and resolves it.
export const DEFAULT_BUILTIN_TYPE = "metric_card";
export const builtinKey = (tool: string, type: string): string => `${tool}|${type}`;

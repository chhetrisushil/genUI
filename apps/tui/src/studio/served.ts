import type { ExperienceWire, ServedExperience } from "@genui/shared";

/** The served Experience a response carries, or null for a legacy-only row (no Blueprint yet). */
export function wireOf(res: ServedExperience): ExperienceWire | null {
  return res.blueprint !== undefined && res.inventory !== undefined && res.dashboard !== undefined
    ? { blueprint: res.blueprint, inventory: res.inventory, dashboard: res.dashboard }
    : null;
}

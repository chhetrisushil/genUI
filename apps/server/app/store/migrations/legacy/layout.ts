import type { MessageLike } from "@genui/i18n";
/**
 * FROZEN (6.3 E1). The legacy dashboard layout (`public_layout`), vendored from `@genui/shared` so
 * the 6.1 migration and V1's verify can still READ a stored checkpoint row. It is a TYPE only: the
 * zod schema was never used at runtime. NEVER EXTEND IT; deleted with the rest of `legacy/` (plan
 * Part 5, ruling U-M). Nothing outside `store/migrations/**` may import this directory (G-F).
 *
 * The leaf types it is built from (`View`, `TimeRange`, `GridPosition`, `ComponentType`,
 * `HydrationPriority`) are still the live wire vocabulary in `@genui/shared`'s `view-types.ts`.
 */
import type { FilterCatalogue } from "@genui/shared";
import type {
  ComponentType,
  GridPosition,
  HydrationPriority,
  TimeRange,
  View,
} from "@genui/shared";

export interface LegacyActionToken {
  tokenId: string;
  requiresRehydration: boolean;
}

export interface LegacyUIComponent {
  id: string;
  type: ComponentType;
  title?: MessageLike;
  /** WHAT = primary requested metric; WHY = supporting context (vision §2.1). */
  role?: "what" | "why";
  position: GridPosition;
  /** The view this component belongs to (omit => the first/default view). */
  viewId?: string;
  /** Opaque data pointer, e.g. "OPQ_001". The only data identity the client sees. */
  opaqueHandle?: string;
  priority: HydrationPriority;
  /** Widget-specific display config (units, series labels, column order...). */
  config?: Record<string, unknown>;
  actions?: Record<string, LegacyActionToken>;
}

export interface LegacyPublicLayoutSchema {
  blueprintId: string;
  title: MessageLike;
  /** The flat, canonical component list: every component across every view. */
  components: LegacyUIComponent[];
  /** Optional grouping of components into views. Absent => a single implicit grid. */
  views?: View[];
  /** Present when the dashboard has time-bound widgets. */
  timeRange?: TimeRange;
  /** Every dimension this dashboard can be re-scoped by (captured at generation time). */
  filters?: FilterCatalogue;
}

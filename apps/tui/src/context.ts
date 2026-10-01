import type { ExperienceWire, TimeRange, UserInfo } from "@genui/shared";
import { type Signal, createSignal } from "@genui/ui-sdk";
import type { DashboardHydration, DashboardStore } from "@genui/ui-sdk";
import type { GenUIClient } from "@genui/ui-sdk";
import { createContext, useContext } from "react";

export type Screen = { name: "login" } | { name: "home" } | { name: "studio"; dashboardId: string };
export type Pane = "canvas" | "chat" | "history" | "help";
export type Mode = "preview" | "edit";

/** App-wide services + navigation (framework-free session, no sessionStorage). */
export interface Services {
  client: GenUIClient;
  session: Signal<UserInfo | null>;
  screen: Signal<Screen>;
  /** First-paint hydration data handed from a generate() call to the studio. */
  seed: Signal<Record<string, import("@genui/shared").CanonicalDataShape> | null>;
  /** A dashboard requested on the CLI, opened once login completes. */
  pendingDashboardId: string | null;
  navigate: (screen: Screen) => void;
  exit: () => void;
}

export const ServicesContext = createContext<Services | null>(null);
export function useServices(): Services {
  const ctx = useContext(ServicesContext);
  if (!ctx) throw new Error("ServicesContext missing");
  return ctx;
}

/** Per-open-dashboard reactive UI state. All signals so components subscribe granularly. */
export interface StudioUi {
  mode: Signal<Mode>;
  pane: Signal<Pane>;
  /** Focused component id on the canvas. */
  focus: Signal<string | null>;
  /** Component id scoped into the next refine prompt (analogue of web refineContext). */
  refineContext: Signal<string | null>;
  historyOpen: Signal<boolean>;
  /** Selected checkpoint index in the history rail (highlight while browsing). */
  historySel: Signal<number>;
  /** Session-local time-range selection; undefined = the dashboard's own window. */
  selectedRange: Signal<TimeRange | undefined>;
  /** The caller may edit (owner or a live edit share): restore and fork need it. */
  canEdit: Signal<boolean>;
  /** The head is a legacy row with no served Experience yet: nothing for the canvas to draw. */
  legacy: Signal<boolean>;
}

export function createStudioUi(): StudioUi {
  return {
    mode: createSignal<Mode>("preview"),
    pane: createSignal<Pane>("canvas"),
    focus: createSignal<string | null>(null),
    refineContext: createSignal<string | null>(null),
    historyOpen: createSignal<boolean>(false),
    historySel: createSignal<number>(0),
    selectedRange: createSignal<TimeRange | undefined>(undefined),
    canEdit: createSignal<boolean>(false),
    legacy: createSignal<boolean>(false),
  };
}

export interface Studio {
  dashboardId: string;
  store: DashboardStore;
  hydration: DashboardHydration;
  /** Checkpoint-scoped hydration while previewing history (null = live head). */
  historyHydration: Signal<DashboardHydration | null>;
  /** The previewed checkpoint's own Experience (null = live head). */
  historyWire: Signal<ExperienceWire | null>;
  ui: StudioUi;
}

export const StudioContext = createContext<Studio | null>(null);
export function useStudio(): Studio {
  const ctx = useContext(StudioContext);
  if (!ctx) throw new Error("StudioContext missing");
  return ctx;
}

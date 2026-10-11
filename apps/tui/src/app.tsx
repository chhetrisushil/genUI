import { type GenUIClient, createSignal } from "@genui/client";
import type { CanonicalDataShape, UserInfo } from "@genui/shared";
import { useApp } from "ink";
import { useMemo } from "react";
import { type Screen, type Services, ServicesContext } from "./context.js";
import { useSignal } from "./hooks/useSignal.js";
import { HomeScreen } from "./screens/HomeScreen.js";
import { LoginScreen } from "./screens/LoginScreen.js";
import { StudioScreen } from "./screens/StudioScreen.js";

export function App({
  client,
  user,
  initialDashboardId,
}: {
  client: GenUIClient;
  /** Pre-authenticated user from a valid --user fast path, else null → login screen. */
  user: UserInfo | null;
  initialDashboardId: string | null;
}): React.ReactElement {
  const { exit } = useApp();

  // biome-ignore lint/correctness/useExhaustiveDependencies: services (signals) are created once for the app's lifetime; re-running on client/user/initialDashboardId change would reset all UI state.
  const services: Services = useMemo(() => {
    const initial: Screen = user
      ? initialDashboardId
        ? { name: "studio", dashboardId: initialDashboardId }
        : { name: "home" }
      : { name: "login" };
    const screen = createSignal<Screen>(initial);
    const session = createSignal<UserInfo | null>(user);
    const seed = createSignal<Record<string, CanonicalDataShape> | null>(null);
    return {
      client,
      session,
      screen,
      seed,
      pendingDashboardId: initialDashboardId,
      navigate: (s) => screen.set(s),
      exit: () => {
        client.closeEvents();
        exit();
      },
    };
    // user/initialDashboardId only seed the initial signals; nav is via signals.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  const screen = useSignal(services.screen);
  const session = useSignal(services.session);

  return (
    <ServicesContext.Provider value={services}>
      {session === null || screen.name === "login" ? (
        <LoginScreen />
      ) : screen.name === "home" ? (
        <HomeScreen />
      ) : (
        // Remount StudioScreen per dashboard id so its controller/store reset cleanly.
        <StudioScreen key={screen.dashboardId} dashboardId={screen.dashboardId} />
      )}
    </ServicesContext.Provider>
  );
}

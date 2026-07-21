import { useMemo } from "react";
import { useApp } from "ink";
import type { CanonicalDataShape, UserInfo } from "@genui/shared";
import { type GenUIClient, createSignal } from "@genui/ui-sdk";
import { type Screen, ServicesContext, type Services } from "./context.js";
import { useSignal } from "./hooks/useSignal.js";
import { LoginScreen } from "./screens/LoginScreen.js";
import { HomeScreen } from "./screens/HomeScreen.js";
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

import { formatListWith } from "@genui/i18n";
import type { UserInfo } from "@genui/shared";
import { Box, Text, useInput } from "ink";
import SelectInput from "ink-select-input";
import Spinner from "ink-spinner";
import { useEffect, useMemo, useState } from "react";
import { useServices } from "../context.js";
import { locale, t } from "../i18n.js";
import { theme } from "../theme.js";

// The RBAC demo lever, mirrored from the web app-shell: pick who you are, then
// every request carries that identity. /api/users is public in open auth mode,
// so we can list users before anyone is logged in.
export function LoginScreen(): React.ReactElement {
  const services = useServices();
  const { client } = services;
  const [users, setUsers] = useState<UserInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    client
      .listUsers()
      .then((r) => alive && setUsers(r.users))
      .catch((e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
    };
  }, [client]);

  useInput((input, key) => {
    if ((key.ctrl && input === "c") || input === "q") services.exit();
  });

  const items = useMemo(
    () =>
      (users ?? []).map((u) => ({
        label: `${u.name}  ${
          u.allowedRegions.length
            ? t("({regions})", { regions: formatListWith(u.allowedRegions, locale) })
            : t("(all regions)")
        }`,
        value: u.id,
      })),
    [users]
  );

  const pick = async (userId: string): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      client.closeEvents(); // drop any prior user's SSE stream before re-auth
      const { user } = await client.login(userId);
      services.session.set(user);
      // Consume a CLI-pending dashboard once; subsequent logins land on home.
      const pending = services.pendingDashboardId;
      services.pendingDashboardId = null;
      services.navigate(pending ? { name: "studio", dashboardId: pending } : { name: "home" });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <Box flexDirection="column" padding={1}>
      <Text bold color={theme.accent}>
        GenUI
        <Text color={theme.dim}> {t("— sign in")}</Text>
      </Text>
      <Box marginTop={1} flexDirection="column">
        {error ? <Text color={theme.critical}>⚠ {error}</Text> : null}
        {busy ? (
          <Text color={theme.accent}>
            <Spinner type="dots" /> {t("signing in…")}
          </Text>
        ) : users === null ? (
          <Text color={theme.dim}>
            <Spinner type="dots" /> {t("loading users…")}
          </Text>
        ) : items.length === 0 ? (
          <Text color={theme.critical}>
            {t("No users found — has the database been seeded (pnpm db:setup)?")}
          </Text>
        ) : (
          <SelectInput items={items} onSelect={(item) => void pick(item.value)} />
        )}
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim}>{t("↑↓ choose · ⏎ sign in · q quit")}</Text>
      </Box>
    </Box>
  );
}

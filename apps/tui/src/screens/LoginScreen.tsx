import { signInWithPassword } from "@genui/client";
import { formatListWith } from "@genui/i18n";
import type { UserInfo } from "@genui/shared";
import { Box, Text, useInput } from "ink";
import SelectInput from "ink-select-input";
import Spinner from "ink-spinner";
import TextInput from "ink-text-input";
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
  // Public, so it can be asked before anyone is signed in. Anything but "password" (an older
  // server, a blip) keeps the demo picker exactly as it was. `null` = not yet known.
  const [mode, setMode] = useState<"open" | "password" | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the retry trigger, re-running the probe on purpose.
  useEffect(() => {
    let alive = true;
    setFailed(false);
    Promise.resolve()
      // The client maps ONLY a 404 (an older server) to "open"; any other failure surfaces here.
      .then(() => client.authMode())
      .then((r) => alive && setMode(r.authMode === "password" ? "password" : "open"))
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, [client, attempt]);
  useInput((input, key) => {
    if (!failed) return;
    if ((key.ctrl && input === "c") || input === "q") services.exit();
    else if (key.return || input === "r") setAttempt((n) => n + 1);
  });
  if (failed)
    return (
      <Box flexDirection="column" padding={1}>
        <Text bold color={theme.accent}>
          GenUI
          <Text color={theme.dim}> {t("— sign in")}</Text>
        </Text>
        <Text color={theme.critical}>
          ⚠ {t("Could not reach the server to check how to sign in.")}
        </Text>
        <Text color={theme.dim}>{t("⏎ retry · q quit")}</Text>
      </Box>
    );
  if (mode === null)
    return (
      <Box padding={1}>
        <Text bold color={theme.accent}>
          GenUI
          <Text color={theme.dim}> {t("— sign in")}</Text>
        </Text>
      </Box>
    );
  return mode === "password" ? <PasswordLogin /> : <PickerLogin />;
}

function finishLogin(services: ReturnType<typeof useServices>, user: UserInfo): void {
  services.session.set(user);
  // Consume a CLI-pending dashboard once; subsequent logins land on home.
  const pending = services.pendingDashboardId;
  services.pendingDashboardId = null;
  services.navigate(pending ? { name: "studio", dashboardId: pending } : { name: "home" });
}

// Password mode: a user id then a password. The password is read by a masked input (it is never
// drawn), lives only in this component's state, is handed to the client for the one request, and
// is cleared whatever the outcome. A rejected attempt shows one generic line.
function PasswordLogin(): React.ReactElement {
  const services = useServices();
  const { client } = services;
  const [userId, setUserId] = useState("");
  const [password, setPassword] = useState("");
  const [field, setField] = useState<"user" | "password">("user");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useInput((input, key) => {
    if (key.ctrl && input === "c") services.exit();
  });

  const submit = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    client.closeEvents(); // drop any prior user's SSE stream before re-auth
    const out = await signInWithPassword((u, p) => client.login(u, p), userId, password);
    setPassword(""); // cleared from state whatever the outcome
    if (out.ok) return finishLogin(services, out.user.user);
    setError(
      out.reason === "invalid"
        ? t("Invalid user or password.")
        : out.reason === "missing"
          ? t("Enter your user and password.")
          : t("Could not sign in. Try again.")
    );
    setField("password");
    setBusy(false);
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
        ) : (
          <>
            <Box>
              <Text color={theme.accent}>{field === "user" ? "› " : "  "}</Text>
              <Text>{t("User")}: </Text>
              <TextInput
                value={userId}
                onChange={setUserId}
                focus={field === "user"}
                onSubmit={() => setField("password")}
              />
            </Box>
            <Box>
              <Text color={theme.accent}>{field === "password" ? "› " : "  "}</Text>
              <Text>{t("Password")}: </Text>
              <TextInput
                value={password}
                onChange={setPassword}
                mask="*"
                focus={field === "password"}
                onSubmit={() => void submit()}
              />
            </Box>
          </>
        )}
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim}>{t("⏎ next / sign in · ctrl+c quit")}</Text>
      </Box>
    </Box>
  );
}

function PickerLogin(): React.ReactElement {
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
      finishLogin(services, user);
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

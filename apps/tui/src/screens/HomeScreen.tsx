import { formatListWith } from "@genui/i18n";
import type { CanonicalDataShape, DashboardSummary } from "@genui/shared";
import { Box, Text, useInput } from "ink";
import SelectInput from "ink-select-input";
import Spinner from "ink-spinner";
import TextInput from "ink-text-input";
import { useEffect, useMemo, useState } from "react";
import { useServices } from "../context.js";
import { locale, t } from "../i18n.js";
import { theme } from "../theme.js";

type Focus = "prompt" | "list";

// Login is done by the CLI before render; this screen lists dashboards and offers
// a generate-new prompt. Selecting a dashboard (or generating one) opens the studio.
export function HomeScreen(): React.ReactElement {
  const services = useServices();
  const { client } = services;
  const user = services.session.get();

  const [dashboards, setDashboards] = useState<DashboardSummary[] | null>(null);
  const [prompt, setPrompt] = useState("");
  const [focus, setFocus] = useState<Focus>("prompt");
  const [generating, setGenerating] = useState(false);
  const [stage, setStage] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    client
      .listDashboards()
      .then((r) => alive && setDashboards(r.dashboards))
      .catch((e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)));
    // Surface generation progress on the home screen too.
    const unsub = client.onEvent((e) => {
      if (e.kind === "generation_progress") setStage(e.stage);
    });
    return () => {
      alive = false;
      unsub();
    };
  }, [client]);

  const generate = async (): Promise<void> => {
    const p = prompt.trim();
    if (p.length === 0 || generating) return;
    setGenerating(true);
    setStage(t("Understanding intent"));
    setError(null);
    try {
      const res = await client.generate(p, `req_${Date.now()}`);
      if (res.data) services.seed.set(res.data as Record<string, CanonicalDataShape>);
      services.navigate({ name: "studio", dashboardId: res.dashboardId });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setGenerating(false);
    }
  };

  useInput((input, key) => {
    if (key.ctrl && input === "c") return services.exit();
    if (generating) return;
    if (input === "u") {
      // Switch user → re-open the picker (RBAC demo lever).
      client.closeEvents();
      void client.logout().catch(() => {}); // revoke the previous user's token; expiry bounds a failure
      services.pendingDashboardId = null;
      services.session.set(null);
      return services.navigate({ name: "login" });
    }
    if (key.tab) setFocus((f) => (f === "prompt" ? "list" : "prompt"));
    if (input === "q" && focus === "list") services.exit();
  });

  const items = useMemo(
    () =>
      (dashboards ?? []).map((d) => ({
        label: `${d.title}${d.published ? " ✓" : ""}`,
        value: d.id,
      })),
    [dashboards]
  );

  if (generating) {
    return (
      <Box flexDirection="column" padding={1}>
        <Text color={theme.accent}>
          <Spinner type="dots" /> {t("Generating dashboard…")}
        </Text>
        {/* The live stage arrives from the server as English text; it is
            msg()-marked there, so translating it here always finds a key. */}
        <Text color={theme.dim}>{t(stage)}</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" padding={1}>
      <Text bold color={theme.accent}>
        GenUI
        <Text color={theme.dim}>
          {" "}
          {t("— signed in as {who} · {regions}", {
            who: user?.name ?? "?",
            regions: formatListWith(user?.allowedRegions ?? [], locale) || t("all"),
          })}
        </Text>
      </Text>

      <Box marginTop={1} flexDirection="column">
        <Text color={focus === "prompt" ? theme.accent : theme.dim}>
          {focus === "prompt" ? "▶ " : "  "}
          {t("Generate a new dashboard:")}
        </Text>
        <Box marginLeft={2}>
          <Text color={theme.accent}>» </Text>
          {focus === "prompt" ? (
            <TextInput
              value={prompt}
              onChange={setPrompt}
              onSubmit={() => void generate()}
              placeholder={t("e.g. Sales trends vs inventory over the last week")}
            />
          ) : (
            <Text color={theme.dim}>{prompt || t("(Tab to focus)")}</Text>
          )}
        </Box>
      </Box>

      <Box marginTop={1} flexDirection="column">
        <Text color={focus === "list" ? theme.accent : theme.dim}>
          {focus === "list" ? "▶ " : "  "}
          {t("Open an existing dashboard:")}
        </Text>
        {error ? <Text color={theme.critical}>⚠ {error}</Text> : null}
        {dashboards === null ? (
          <Text color={theme.dim}>
            <Spinner type="dots" /> {t("loading…")}
          </Text>
        ) : items.length === 0 ? (
          <Text color={theme.dim}> {t("(none yet — generate one above)")}</Text>
        ) : (
          <Box marginLeft={2}>
            <SelectInput
              isFocused={focus === "list"}
              items={items}
              onSelect={(item) => services.navigate({ name: "studio", dashboardId: item.value })}
            />
          </Box>
        )}
      </Box>

      <Box marginTop={1}>
        <Text color={theme.dim}>{t("Tab switch · ⏎ open/generate · u switch user · q quit")}</Text>
      </Box>
    </Box>
  );
}

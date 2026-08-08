import { appDb } from "./db";

// ── Which dashboard a Slack thread is about ──────────────────────────────────
// A reply in a thread means "change THAT dashboard", so the mapping has to
// outlive the process — a bot restart mid-conversation must not silently turn
// the next refinement into a brand-new dashboard.

const key = (channel: string, threadTs: string): string => `${channel}:${threadTs}`;

export async function rememberThreadDashboard(input: {
  channel: string;
  threadTs: string;
  dashboardId: string;
}): Promise<void> {
  await appDb.query(
    `INSERT INTO app.slack_threads (thread_key, dashboard_id)
     VALUES ($1, $2)
     ON CONFLICT (thread_key) DO UPDATE SET dashboard_id = EXCLUDED.dashboard_id`,
    [key(input.channel, input.threadTs), input.dashboardId]
  );
}

export async function threadDashboard(
  channel: string,
  threadTs: string
): Promise<string | undefined> {
  const { rows } = await appDb.query(
    "SELECT dashboard_id FROM app.slack_threads WHERE thread_key = $1",
    [key(channel, threadTs)]
  );
  return rows[0]?.dashboard_id as string | undefined;
}

import type { ChangelistInfo, CodegenFile, CodegenTarget } from "@genui/shared";
import { appDb, newId } from "./db";

function toInfo(r: Record<string, unknown>): ChangelistInfo {
  return {
    id: r.id as string,
    dashboardId: r.dashboard_id as string,
    title: r.title as string,
    target: r.target as CodegenTarget,
    team: r.team as string,
    status: r.status as "open" | "merged",
    summary: r.summary as string,
    files: r.files as CodegenFile[],
    createdBy: r.created_by as string,
    createdAt: new Date(r.created_at as string).toISOString(),
  };
}

export async function createChangelist(input: {
  dashboardId: string;
  title: string;
  target: CodegenTarget;
  team: string;
  summary: string;
  files: CodegenFile[];
  createdBy: string;
}): Promise<ChangelistInfo> {
  const id = newId("cl");
  const { rows } = await appDb.query(
    `INSERT INTO app.changelists (id, dashboard_id, title, target, team, summary, files, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [
      id,
      input.dashboardId,
      input.title,
      input.target,
      input.team,
      input.summary,
      JSON.stringify(input.files),
      input.createdBy,
    ]
  );
  return toInfo(rows[0]);
}

export async function listChangelists(userId: string): Promise<ChangelistInfo[]> {
  const { rows } = await appDb.query(
    "SELECT * FROM app.changelists WHERE created_by = $1 ORDER BY created_at DESC",
    [userId]
  );
  return rows.map(toInfo);
}

export async function getChangelist(id: string): Promise<ChangelistInfo | undefined> {
  const { rows } = await appDb.query("SELECT * FROM app.changelists WHERE id = $1", [id]);
  return rows[0] ? toInfo(rows[0]) : undefined;
}

export async function setChangelistStatus(id: string, status: "open" | "merged"): Promise<void> {
  await appDb.query("UPDATE app.changelists SET status = $2 WHERE id = $1", [id, status]);
}

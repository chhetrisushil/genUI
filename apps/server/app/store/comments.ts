import type { CommentInfo } from "@genui/shared";
import { appDb, newId } from "./db";

// Schema-driven comments: keyed by component_id so a pin follows its widget
// when the layout is rearranged (component_id null = board-level note).

export async function addComment(input: {
  dashboardId: string;
  componentId: string | null;
  authorId: string;
  body: string;
}): Promise<CommentInfo> {
  const id = newId("cmt");
  const { rows } = await appDb.query(
    `INSERT INTO app.comments (id, dashboard_id, component_id, author_id, body)
     VALUES ($1, $2, $3, $4, $5) RETURNING created_at`,
    [id, input.dashboardId, input.componentId, input.authorId, input.body]
  );
  const author = await appDb.query("SELECT name FROM app.users WHERE id = $1", [input.authorId]);
  return {
    id,
    componentId: input.componentId,
    authorId: input.authorId,
    authorName: author.rows[0]?.name ?? input.authorId,
    body: input.body,
    resolved: false,
    createdAt: new Date(rows[0].created_at).toISOString(),
  };
}

export async function listComments(dashboardId: string): Promise<CommentInfo[]> {
  const { rows } = await appDb.query(
    `SELECT c.*, u.name AS author_name FROM app.comments c
       JOIN app.users u ON u.id = c.author_id
      WHERE c.dashboard_id = $1 ORDER BY c.created_at`,
    [dashboardId]
  );
  return rows.map((r) => ({
    id: r.id,
    componentId: r.component_id,
    authorId: r.author_id,
    authorName: r.author_name,
    body: r.body,
    resolved: r.resolved,
    createdAt: new Date(r.created_at).toISOString(),
  }));
}

/** Resolve/reopen a comment OF THIS DASHBOARD (false when it has no such comment): access was
 * resolved for `dashboardId`, so a comment id of another dashboard must not be reachable. */
export async function resolveComment(
  dashboardId: string,
  id: string,
  resolved: boolean
): Promise<boolean> {
  const { rowCount } = await appDb.query(
    "UPDATE app.comments SET resolved = $3, resolved_at = CASE WHEN $3 THEN now() ELSE NULL END WHERE id = $1 AND dashboard_id = $2",
    [id, dashboardId, resolved]
  );
  return (rowCount ?? 0) > 0;
}

/** Delete a comment OF THIS DASHBOARD (false when it has no such comment). */
export async function deleteComment(dashboardId: string, id: string): Promise<boolean> {
  const { rowCount } = await appDb.query(
    "DELETE FROM app.comments WHERE id = $1 AND dashboard_id = $2",
    [id, dashboardId]
  );
  return (rowCount ?? 0) > 0;
}

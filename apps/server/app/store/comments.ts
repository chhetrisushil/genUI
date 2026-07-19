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
  const author = await appDb.query(`SELECT name FROM app.users WHERE id = $1`, [input.authorId]);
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

export async function resolveComment(id: string, resolved: boolean): Promise<void> {
  await appDb.query(
    `UPDATE app.comments SET resolved = $2, resolved_at = CASE WHEN $2 THEN now() ELSE NULL END WHERE id = $1`,
    [id, resolved]
  );
}

export async function deleteComment(id: string): Promise<void> {
  await appDb.query(`DELETE FROM app.comments WHERE id = $1`, [id]);
}

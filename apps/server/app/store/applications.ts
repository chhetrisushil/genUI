import type { Application, ApplicationSummary, NavItem, StyleGuide } from "@genui/shared";
import { appDb, newId } from "./db";

// Applications — the target web app a developer builds pages for. Pages
// (dashboards) reference an application via dashboards.application_id; the ordered
// navigation is an inline `nav` jsonb column (see store/migrate.ts). Owned by a
// single user for the MVP (org/tenancy is deferred).

function toSummary(r: Record<string, unknown>): ApplicationSummary {
  return {
    id: r.id as string,
    ownerId: r.owner_id as string,
    name: r.name as string,
    slug: r.slug as string,
    createdAt: new Date(r.created_at as string).toISOString(),
    updatedAt: new Date(r.updated_at as string).toISOString(),
  };
}

function toApplication(r: Record<string, unknown>): Application {
  return {
    ...toSummary(r),
    nav: (r.nav ?? []) as NavItem[],
    style: (r.style ?? {}) as StyleGuide,
  };
}

export async function createApplication(input: {
  ownerId: string;
  name: string;
  slug: string;
}): Promise<string> {
  const id = newId("app");
  await appDb.query(
    "INSERT INTO app.applications (id, owner_id, name, slug) VALUES ($1, $2, $3, $4)",
    [id, input.ownerId, input.name, input.slug]
  );
  return id;
}

export async function listApplications(ownerId: string): Promise<ApplicationSummary[]> {
  const { rows } = await appDb.query(
    "SELECT * FROM app.applications WHERE owner_id = $1 ORDER BY created_at DESC",
    [ownerId]
  );
  return rows.map(toSummary);
}

export async function getApplication(id: string): Promise<Application | undefined> {
  const { rows } = await appDb.query("SELECT * FROM app.applications WHERE id = $1", [id]);
  return rows[0] ? toApplication(rows[0]) : undefined;
}

export async function getApplicationBySlug(slug: string): Promise<Application | undefined> {
  const { rows } = await appDb.query("SELECT * FROM app.applications WHERE slug = $1", [slug]);
  return rows[0] ? toApplication(rows[0]) : undefined;
}

/** Replace an application's ordered navigation atomically (console "arrange nav"). */
export async function setNav(applicationId: string, nav: NavItem[]): Promise<void> {
  await appDb.query("UPDATE app.applications SET nav = $2, updated_at = now() WHERE id = $1", [
    applicationId,
    JSON.stringify(nav),
  ]);
}

/** Set an application's style guide (brand tokens + guidance). */
export async function setStyle(applicationId: string, style: StyleGuide): Promise<void> {
  await appDb.query("UPDATE app.applications SET style = $2, updated_at = now() WHERE id = $1", [
    applicationId,
    JSON.stringify(style),
  ]);
}

/** An application's brand render tokens (for the public serving path). */
export async function getApplicationStyleForPage(
  applicationId: string
): Promise<StyleGuide["tokens"] | undefined> {
  const { rows } = await appDb.query("SELECT style FROM app.applications WHERE id = $1", [
    applicationId,
  ]);
  return (rows[0]?.style as StyleGuide | undefined)?.tokens;
}

/** The application's free-text brand guidance, for grounding the compose/refine
 * prompt so generated pages are on-brand at creation time. Undefined when unset
 * or blank (so callers can conditionally append it). */
export async function getApplicationGuide(applicationId: string): Promise<string | undefined> {
  const { rows } = await appDb.query("SELECT style FROM app.applications WHERE id = $1", [
    applicationId,
  ]);
  const guide = (rows[0]?.style as StyleGuide | undefined)?.guide;
  return typeof guide === "string" && guide.trim().length > 0 ? guide.trim() : undefined;
}

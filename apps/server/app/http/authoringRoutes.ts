import type * as http from "node:http";
import { msg } from "@genui/i18n";
import { SourceKind } from "@genui/shared";
import { Operation as OperationSchema } from "@loomwork/ui-core";
import { authorOpRefusal } from "../authoring/ops";
import { saltClientOrder } from "../authoring/orderKeys";
import { UserFacingError } from "../errors";
import { selfApprovalAllowed } from "../services/approvalPolicy";
import { authoringAccess as access } from "../services/authoringAccess";
import * as authoring from "../services/authoringBlueprints";
import { refineBlueprint } from "../services/authoringRefine";
import { authoringPreviewWire } from "../services/experience";
import * as governance from "../services/governance";
import * as authhydrate from "../services/hydrate";
import * as ingest from "../services/ingest";
import * as publish from "../services/publish";
import { releaseManifest } from "../services/release-locales";
import { foreignHeadLineages, scriptReferencedByOwner } from "../store/authoringAccess";
import { getAuthoringVersion } from "../store/authoringVersions";

// ── /api/authoring/* — the authoring platform's HTTP surface (slice 6.2 / A4b) ─
// Version-controlled blueprints (the developer workflow) over the sealed-Experience store.
//
// There is no per-route readiness gate: the pre-6.3 boot guard (store/legacyGuard.ts, run by main.ts)
// refuses to start on any database that is not post-6.3, so every route here serves a migrated store.
//
// THE AUTHORIZATION MODEL (one place; the guards are in services/authoringAccess.ts):
//   lineage id     the caller must OWN it; unknown and foreign are the SAME 404.
//   version hash   every hash the caller supplies must be in the ANCESTRY of the head of a lineage
//                  the caller owns (merge operands, a rebase target, a fork barrier, and the
//                  subject of presubmit / approval / promote / rollback / hydrate / release-locales,
//                  which must be in the history of THAT lineage's head). Same 404.
//   author, owner  the authenticated principal. No request field can set either.
//   approval vote  approver MEMBERSHIP (the service), not lineage ownership: an external approver
//                  votes on a blueprint they cannot read.
//   op             the author-op allowlist (authoring/ops.ts): declassify*, bindProjection and
//                  setRole are refused, also nested in a `prompt` and as fields of an inserted node.

export interface AuthoringHttp {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  path: string;
  method: string;
  /** The authenticated principal. */
  userId: string;
  /** The request's resolved locale (`?locale=` outranks `Accept-Language`). */
  locale: string;
  json: (res: http.ServerResponse, status: number, body: unknown) => void;
  parseBody: (req: http.IncomingMessage) => Promise<unknown>;
  /** The router's error boundary (UserFacingError -> its status, anything else -> 500 + errorId). */
  handle: (fn: () => Promise<void>) => Promise<boolean>;
}

const SOURCE_KINDS: ReadonlySet<string> = new Set(SourceKind.options.filter((k) => k !== "merge"));

/** A path segment, decoded; a malformed escape is just an id nothing has (the usual 404). */
const decode = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

const isString = (v: unknown): v is string => typeof v === "string" && v !== "";
const stringsOf = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : undefined;

/**
 * The head, as a view a client can show: the graph plus whether the head is another principal's
 * (`headForeign`; then the view is redacted by `graphOf`: no head content, no foreign graph entries).
 */
async function viewOf(
  id: string
): Promise<Omit<authoring.GraphView, "headForeign"> & { headForeign: boolean }> {
  const { headForeign, ...graph } = await authoring.graphOf(id);
  // Redacted (another owner's head) OR filed under another of the caller's own lineages.
  return {
    ...graph,
    headForeign: headForeign === true || graph.head?.experienceId !== graph.lineage.id,
  };
}

/**
 * The login-free public page of a published blueprint (mounted above the auth gate).
 */
export async function publicAuthoringPage(
  token: string,
  locale: string
): Promise<publish.PublicPayload> {
  return publish.publicPayload(token, locale); // asserts the boot guard itself
}

/** Handle one `/api/authoring/*` request; false when no route matches (the router 404s). */
export async function routeAuthoring(h: AuthoringHttp): Promise<boolean> {
  const { req, res, url, path, method, userId, locale, json, parseBody, handle } = h;
  if (!path.startsWith("/api/authoring/")) return false;
  const route = handle;

  if (path === "/api/authoring/blueprints" && method === "GET") {
    return route(async () => {
      const lineages = await authoring.listBlueprints(userId);
      const foreign = await foreignHeadLineages(lineages.map((l) => l.id));
      json(res, 200, {
        blueprints: lineages.map((l) => ({ ...l, headForeign: foreign.has(l.id) })),
      });
    });
  }
  if (path === "/api/authoring/blueprints" && method === "POST") {
    return route(async () => {
      const body = (await parseBody(req)) as { title?: unknown; sourceKind?: unknown };
      const title = String(body.title ?? "").trim() || "Untitled blueprint";
      const sourceKind =
        typeof body.sourceKind === "string" && SOURCE_KINDS.has(body.sourceKind)
          ? body.sourceKind
          : undefined;
      // The owner is the principal, never a field of the body.
      json(
        res,
        200,
        await authoring.createBlueprint({
          ownerId: userId,
          title,
          ...(sourceKind !== undefined && { sourceKind }),
        })
      );
    });
  }
  // Tools an author can bind a widget to (built-in reshaper exists for the type).
  if (path === "/api/authoring/tools" && method === "GET") {
    return route(async () => {
      const component = url.searchParams.get("component") ?? "";
      json(res, 200, { tools: await authhydrate.compatibleTools(component) });
    });
  }
  if (path === "/api/authoring/ingest" && method === "POST") {
    return route(async () => {
      const body = (await parseBody(req)) as {
        kind?: ingest.IngestKind;
        title?: string;
        figma?: unknown;
        text?: string;
        imageBase64?: string;
        mimeType?: string;
      };
      if (
        body.kind !== "figma" &&
        body.kind !== "prd" &&
        body.kind !== "prompt" &&
        body.kind !== "screenshot"
      ) {
        return json(res, 400, { error: msg("kind must be one of figma|prd|prompt|screenshot") });
      }
      json(
        res,
        200,
        await ingest.ingestBlueprint({
          ownerId: userId,
          kind: body.kind,
          ...(body.title && { title: body.title }),
          ...(body.figma !== undefined && { figma: body.figma }),
          ...(body.text && { text: body.text }),
          ...(body.imageBase64 && { imageBase64: body.imageBase64 }),
          ...(body.mimeType && { mimeType: body.mimeType }),
        })
      );
    });
  }
  if (path === "/api/authoring/merge" && method === "POST") {
    return route(async () => {
      const body = (await parseBody(req)) as {
        ourVersion?: unknown;
        theirVersion?: unknown;
        title?: unknown;
      };
      if (!isString(body.ourVersion) || !isString(body.theirVersion))
        return json(res, 400, { error: msg("ourVersion and theirVersion are required") });
      // BOTH operands must be in the ancestry of the head of a lineage the caller owns. Owning the
      // lineage a hash is filed under is not enough (a fork's barrier is its parent's), and a hash
      // the caller merely knows reads nothing.
      await access.readableVersion(userId, body.ourVersion);
      await access.readableVersion(userId, body.theirVersion);
      json(
        res,
        200,
        await authoring.mergeBlueprints({
          ourVersion: body.ourVersion,
          theirVersion: body.theirVersion,
          ownerId: userId,
          author: userId,
          ...(isString(body.title) && { title: body.title }),
        })
      );
    });
  }
  const versionMatch = /^\/api\/authoring\/versions\/([^/]+)$/.exec(path);
  if (versionMatch && method === "GET") {
    return route(async () => {
      const hash = decode(versionMatch[1] as string);
      await access.readableVersion(userId, hash);
      const version = await getAuthoringVersion(hash);
      if (!version) return json(res, 404, { error: msg("version not found") });
      json(res, 200, version);
    });
  }
  // The approver inbox + policy. Both are the CALLER's own view: `pendingFor` only accepts `me`.
  if (path === "/api/authoring/policy" && method === "GET") {
    return route(async () => {
      json(res, 200, { selfApprovalAllowed: selfApprovalAllowed() });
    });
  }
  if (path === "/api/authoring/approvals" && method === "GET") {
    return route(async () => {
      if (url.searchParams.get("pendingFor") !== "me")
        return json(res, 400, { error: msg("pendingFor must be 'me'") });
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? undefined : Number(rawLimit);
      if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1))
        return json(res, 400, { error: msg("limit must be a positive integer") });
      const after = url.searchParams.get("after");
      json(
        res,
        200,
        await governance.pendingApprovalsFor(userId, {
          ...(limit !== undefined && { limit }),
          ...(after !== null && after !== "" && { after }),
        })
      );
    });
  }
  // The version an approval binds, drawn for an approver who cannot read the lineage.
  const approvalPreviewMatch = /^\/api\/authoring\/approvals\/([^/]+)\/preview$/.exec(path);
  if (approvalPreviewMatch && method === "GET") {
    return route(async () => {
      json(
        res,
        200,
        await governance.previewForApprover({
          approvalId: decode(approvalPreviewMatch[1] as string),
          approver: userId,
          locale,
        })
      );
    });
  }
  // Approval vote is gated by APPROVER MEMBERSHIP (enforced in the service),
  // not blueprint ownership — an external approver must be able to vote on a
  // lineage they don't own.
  const voteMatch = /^\/api\/authoring\/approvals\/([^/]+)\/vote$/.exec(path);
  if (voteMatch && method === "POST") {
    return route(async () => {
      const body = (await parseBody(req)) as {
        decision?: string;
        comment?: string;
        viewDigest?: unknown;
      };
      if (body.decision !== "approve" && body.decision !== "reject") {
        return json(res, 400, { error: msg("decision must be 'approve' or 'reject'") });
      }
      json(
        res,
        200,
        await governance.castVote({
          approvalId: voteMatch[1] as string,
          approver: userId,
          decision: body.decision,
          viewDigest: typeof body.viewDigest === "string" ? body.viewDigest : undefined,
          ...(body.comment && { comment: body.comment }),
        })
      );
    });
  }

  const bpMatch =
    /^\/api\/authoring\/blueprints\/([^/]+)(\/op|\/refine|\/fork|\/scrub|\/rebase|\/presubmit|\/governance|\/approvals|\/promote|\/rollback|\/publish|\/bind-tool|\/hydrate|\/release-locales|\/preview)?$/.exec(
      path
    );
  if (!bpMatch) return false;
  const id = decode(bpMatch[1] as string);
  const sub = bpMatch[2];

  /** The version a request names (default: the head), proven to be in the history of THIS lineage's head. */
  const subjectVersion = async (explicit: unknown): Promise<string> => {
    const lineage = await access.ownedLineage(userId, id);
    const hash = explicit === undefined || explicit === "" ? lineage.headVersion : explicit;
    if (!isString(hash)) throw new UserFacingError("version not found", 404);
    await access.versionOfOwned(userId, id, hash);
    return hash;
  };

  if (method === "GET" && sub === undefined) {
    return route(async () => {
      await access.ownedLineage(userId, id);
      json(res, 200, await viewOf(id));
    });
  }
  // The canvas payload: the version compiled for the PUBLIC audience in `locale` (what the
  // published page will show), the handles `POST …/hydrate` serves, and a deterministic sample for
  // every unbound data node under a preview-only synthetic handle. Nothing is persisted.
  if (method === "GET" && sub === "/preview") {
    return route(async () => {
      const lineage = await access.ownedLineage(userId, id);
      const versionHash = await subjectVersion(url.searchParams.get("version") ?? undefined);
      const version = await getAuthoringVersion(versionHash);
      if (version === undefined) return json(res, 404, { error: msg("version not found") });
      json(res, 200, {
        versionHash,
        ...authoringPreviewWire(version, lineage.ownerId, locale, lineage.title),
      });
    });
  }
  if (method === "POST" && sub === "/op") {
    return route(async () => {
      await access.ownedLineage(userId, id);
      const body = (await parseBody(req)) as { op?: unknown; expectedHead?: unknown };
      if (body.op === undefined) return json(res, 400, { error: msg("op is required") });
      const parsed = OperationSchema.safeParse(body.op);
      if (!parsed.success)
        return json(res, 422, {
          ok: false,
          error: `invalid operation: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
        });
      // The allowlist is the wire's: a refused op appends NOTHING.
      const refusal = authorOpRefusal(parsed.data);
      if (refusal !== undefined)
        return json(res, 422, { ok: false, code: refusal.code, error: refusal.message });
      // A `prompt` is minted SERVER-SIDE by refine, with the ops it materialised from a model
      // call. A client-sent one would carry its own `materialized` under a "prompt" label and forge
      // history, so the route refuses it (nested refusals above keep their own codes).
      if (parsed.data.type === "prompt")
        return json(res, 422, {
          ok: false,
          code: "op-not-allowed",
          error: 'operation "prompt" is produced by refine, not sent by a client',
        });
      // A client-supplied QuickJS script must already be one of THIS caller's (a blob named by a
      // version of a lineage they own); otherwise it is the same 422 as a missing blob, so a known
      // content address cannot be probed for or reused across tenants.
      if (parsed.data.type === "remapProvider" && parsed.data.spec.reshaping.engine === "QuickJS") {
        const ref = parsed.data.spec.reshaping.scriptRef;
        if (!(await scriptReferencedByOwner(userId, ref)))
          return json(res, 422, {
            ok: false,
            error: `provider script ${ref} is not in the content store`,
          });
      }
      // The client's order key is only a POSITION hint (it mints unsalted keys, so two owners
      // appending from the same siblings would tie): the server re-mints it author-salted.
      const op =
        parsed.data.type === "insertNode" || parsed.data.type === "moveNode"
          ? saltClientOrder(parsed.data, (await authoring.loadHead(id)).head, userId)
          : parsed.data;
      const result = await authoring.applyOp({
        blueprintId: id,
        op,
        author: userId,
        ...(isString(body.expectedHead) && { expectedHead: body.expectedHead }),
      });
      json(res, result.ok ? 200 : 422, result);
    });
  }
  if (method === "POST" && sub === "/refine") {
    return route(async () => {
      await access.ownedLineage(userId, id);
      const body = (await parseBody(req)) as { instruction?: unknown };
      const instruction = typeof body.instruction === "string" ? body.instruction.trim() : "";
      if (!instruction) return json(res, 400, { error: msg("instruction is required") });
      const result = await refineBlueprint({ blueprintId: id, instruction, author: userId });
      json(res, result.ok ? 200 : 422, result);
    });
  }
  if (method === "POST" && sub === "/fork") {
    return route(async () => {
      await access.ownedLineage(userId, id); // read access to the PARENT
      const body = (await parseBody(req)) as { atVersion?: unknown; title?: unknown };
      let atVersion: string | undefined;
      if (body.atVersion !== undefined && body.atVersion !== "") {
        if (!isString(body.atVersion)) throw new UserFacingError("version not found", 404);
        await access.versionOfOwned(userId, id, body.atVersion);
        atVersion = body.atVersion;
      }
      json(
        res,
        200,
        await authoring.forkBlueprint({
          blueprintId: id,
          ownerId: userId,
          ...(atVersion !== undefined && { atVersion }),
          ...(isString(body.title) && { title: body.title }),
        })
      );
    });
  }
  if (method === "POST" && sub === "/scrub") {
    return route(async () => {
      await access.ownedLineage(userId, id);
      const body = (await parseBody(req)) as { uptoSeq?: unknown };
      if (
        body.uptoSeq !== undefined &&
        !(typeof body.uptoSeq === "number" && Number.isInteger(body.uptoSeq) && body.uptoSeq >= 0)
      )
        return json(res, 400, { error: msg("uptoSeq must be a non-negative integer") });
      json(
        res,
        200,
        await authoring.scrubBlueprint({
          blueprintId: id,
          ...(typeof body.uptoSeq === "number" && { uptoSeq: body.uptoSeq }),
        })
      );
    });
  }
  if (method === "POST" && sub === "/rebase") {
    return route(async () => {
      await access.ownedLineage(userId, id); // the rebase SOURCE
      const body = (await parseBody(req)) as { ontoVersion?: unknown; title?: unknown };
      if (!isString(body.ontoVersion))
        return json(res, 400, { error: msg("ontoVersion is required") });
      await access.readableVersion(userId, body.ontoVersion);
      const result = await authoring.rebaseBlueprint({
        blueprintId: id,
        ontoVersion: body.ontoVersion,
        ownerId: userId,
        author: userId,
        ...(isString(body.title) && { title: body.title }),
      });
      json(res, result.ok ? 200 : 422, result);
    });
  }
  // ── Governance: presubmit → approval → promote ──────────────────────────
  if (method === "GET" && sub === "/governance") {
    return route(async () => {
      await access.ownedLineage(userId, id);
      json(res, 200, await governance.governanceView(id));
    });
  }
  if (method === "POST" && sub === "/presubmit") {
    return route(async () => {
      const body = (await parseBody(req)) as { versionHash?: unknown };
      const versionHash = await subjectVersion(body.versionHash);
      json(
        res,
        200,
        await governance.runPresubmit({ blueprintId: id, versionHash, actor: userId })
      );
    });
  }
  if (method === "POST" && sub === "/approvals") {
    return route(async () => {
      const body = (await parseBody(req)) as {
        versionHash?: unknown;
        quorum?: unknown;
        approvers?: unknown;
      };
      const versionHash = await subjectVersion(body.versionHash);
      const approvers = stringsOf(body.approvers);
      const result = await governance.submitForApproval({
        blueprintId: id,
        versionHash,
        createdBy: userId,
        ...(typeof body.quorum === "number" && { requiredQuorum: body.quorum }),
        ...(approvers !== undefined && { approvers }),
      });
      json(res, result.ok ? 200 : 422, result);
    });
  }
  // Locale readiness for this version, BEFORE anyone hits the block. A gate
  // whose answer is only discoverable by tripping it is a gate people learn
  // to route around.
  if (method === "GET" && sub === "/release-locales") {
    return route(async () => {
      const versionHash = await subjectVersion(url.searchParams.get("versionHash") ?? undefined);
      const version = await getAuthoringVersion(versionHash);
      if (version === undefined) return json(res, 404, { error: msg("version not found") });
      json(res, 200, releaseManifest(version));
    });
  }
  if (method === "POST" && sub === "/promote") {
    return route(async () => {
      const body = (await parseBody(req)) as { versionHash?: unknown };
      const versionHash = await subjectVersion(body.versionHash);
      json(res, 200, {
        production: await governance.promote({ blueprintId: id, versionHash, actor: userId }),
      });
    });
  }
  if (method === "POST" && sub === "/rollback") {
    return route(async () => {
      const body = (await parseBody(req)) as { versionHash?: unknown };
      if (!isString(body.versionHash))
        return json(res, 400, { error: msg("versionHash is required") });
      const versionHash = await subjectVersion(body.versionHash);
      json(res, 200, {
        production: await governance.rollback({ blueprintId: id, versionHash, actor: userId }),
      });
    });
  }
  if (method === "POST" && sub === "/publish") {
    return route(async () => {
      await access.ownedLineage(userId, id);
      json(res, 200, await publish.publishBlueprint({ blueprintId: id, publisherId: userId }));
    });
  }
  // ── Live-data hydration ─────────────────────────────────────────────────
  if (method === "POST" && sub === "/bind-tool") {
    return route(async () => {
      await access.ownedLineage(userId, id);
      const body = (await parseBody(req)) as { nodeId?: unknown; toolName?: unknown };
      if (!isString(body.nodeId) || !isString(body.toolName)) {
        return json(res, 400, { error: msg("nodeId and toolName are required") });
      }
      const result = await authhydrate.bindToolProvider({
        blueprintId: id,
        nodeId: body.nodeId,
        toolName: body.toolName,
        author: userId,
      });
      json(res, result.ok ? 200 : 422, result);
    });
  }
  if (method === "POST" && sub === "/hydrate") {
    return route(async () => {
      const body = (await parseBody(req)) as { versionHash?: unknown; handles?: unknown };
      const versionHash = await subjectVersion(body.versionHash);
      const handles = stringsOf(body.handles);
      json(
        res,
        200,
        await authhydrate.hydrateBlueprint({
          versionHash,
          principal: userId,
          ...(handles !== undefined && { handles }),
        })
      );
    });
  }
  return false;
}

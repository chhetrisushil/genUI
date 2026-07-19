import type * as http from "node:http";
import type {
  ForkResponse,
  GenerateRequest,
  HydrateRequest,
  LoginRequest,
  PatchLayoutRequest,
  RefineRequest,
  ShareRequest,
  SharedViewResponse,
} from "@genui/shared";
import * as svc from "../services/dashboards";
import { UserFacingError } from "../services/dashboards";
import * as store from "../store/dashboards";
import { getShare } from "../store/shares";
import { getUser, listUsers } from "../store/users";
import { listNotifications, markNotificationsRead } from "../store/notifications";
import { newId } from "../store/db";
import { login, userIdFor } from "./auth";
import { addClient, removeClient } from "./sse";
import type { DomainMcpServer } from "../domain/mcpServer";

export interface RouteContext {
  mcp: DomainMcpServer;
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function parseBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    req.on("data", (c: Uint8Array) => chunks.push(c));
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf-8");
        resolve(text.length > 0 ? (JSON.parse(text) as unknown) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

/** Route the /api surface. Returns true if the request was handled. */
export function createApiRouter(ctx: RouteContext): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean> {
  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";
    if (!path.startsWith("/api/")) return false;

    const handle = async (fn: Handler) => {
      try {
        await fn(req, res);
      } catch (err) {
        if (err instanceof UserFacingError) {
          json(res, err.status, { error: err.message });
        } else {
          console.error(`[api] ${method} ${path} failed:`, err);
          json(res, 500, { error: String(err instanceof Error ? err.message : err) });
        }
      }
      return true;
    };

    // ── Public endpoints ────────────────────────────────────────────────────
    if (method === "POST" && path === "/api/auth/login") {
      return handle(async () => {
        const body = (await parseBody(req)) as LoginRequest;
        const result = await login(String(body.userId ?? ""));
        if (!result) return json(res, 401, { error: "unknown user" });
        json(res, 200, result);
      });
    }
    if (method === "GET" && path === "/api/users") {
      return handle(async () => json(res, 200, { users: await listUsers() }));
    }

    // ── Demo admin triggers (no auth on purpose — curl-able) ────────────────
    if (method === "POST" && path === "/api/admin/tools/add-forecast") {
      return handle(async () =>
        json(res, 200, { added: ctx.mcp.addForecastTool(), tool: "sales.forecast" })
      );
    }
    if (method === "POST" && path === "/api/admin/tools/drift-summary") {
      return handle(async () =>
        json(res, 200, { drifted: ctx.mcp.driftSummaryTool(), tool: "sales.summary" })
      );
    }

    // ── Everything below requires a user ────────────────────────────────────
    const userId = userIdFor(req);
    if (userId === undefined) {
      json(res, 401, { error: "not authenticated" });
      return true;
    }

    if (method === "GET" && path === "/api/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(`data: ${JSON.stringify({ kind: "hello" })}\n\n`);
      addClient(userId, res);
      req.on("close", () => removeClient(userId, res));
      return true;
    }

    if (method === "GET" && path === "/api/notifications") {
      return handle(async () => json(res, 200, { notifications: await listNotifications(userId) }));
    }
    if (method === "POST" && path === "/api/notifications/read") {
      return handle(async () => {
        await markNotificationsRead(userId);
        json(res, 200, { ok: true });
      });
    }

    if (method === "GET" && path === "/api/dashboards") {
      return handle(async () => json(res, 200, { dashboards: await store.listDashboards(userId) }));
    }

    if (method === "POST" && path === "/api/generate") {
      return handle(async () => {
        const body = (await parseBody(req)) as GenerateRequest & { requestId?: string };
        const prompt = String(body.prompt ?? "").trim();
        if (prompt.length === 0) return json(res, 400, { error: "missing prompt" });
        const result = await svc.generateDashboard(userId, prompt, body.requestId ?? newId("req"));
        json(res, 200, result);
      });
    }

    if (method === "POST" && path === "/api/hydrate") {
      return handle(async () => {
        const body = (await parseBody(req)) as HydrateRequest;
        json(res, 200, await svc.hydrate(body, userId));
      });
    }

    // ── Share views ─────────────────────────────────────────────────────────
    const sharedMatch = /^\/api\/shared\/([^/]+)$/.exec(path);
    if (method === "GET" && sharedMatch) {
      return handle(async () => {
        const share = await getShare(sharedMatch[1]);
        if (!share) return json(res, 404, { error: "share link not found" });
        const checkpoint = await store.getCheckpoint(share.checkpointId);
        if (!checkpoint) return json(res, 404, { error: "shared content missing" });
        const sharer = await getUser(share.createdBy);
        const response: SharedViewResponse = {
          layout: checkpoint.layout,
          mode: share.mode,
          sharedBy: sharer?.name ?? share.createdBy,
          sharedAt: share.createdAt,
        };
        if (share.mode === "snapshot" && share.snapshotId !== undefined) {
          const snap = await store.getSnapshot(share.snapshotId);
          if (snap) {
            response.data = snap.data;
            response.sharedAt = snap.createdAt;
          }
        }
        json(res, 200, response);
      });
    }
    const sharedForkMatch = /^\/api\/shared\/([^/]+)\/fork$/.exec(path);
    if (method === "POST" && sharedForkMatch) {
      return handle(async () => {
        const share = await getShare(sharedForkMatch[1]);
        if (!share) return json(res, 404, { error: "share link not found" });
        const checkpoint = await store.getCheckpoint(share.checkpointId);
        if (!checkpoint) return json(res, 404, { error: "shared content missing" });
        const dashboardId = await svc.forkDashboard({
          sourceCheckpoint: checkpoint,
          newOwner: userId,
          titleSuffix: " (remix)",
        });
        json(res, 200, { dashboardId } satisfies ForkResponse);
      });
    }

    // ── Per-dashboard endpoints ─────────────────────────────────────────────
    const dashMatch = /^\/api\/dashboards\/([^/]+)(\/.*)?$/.exec(path);
    if (dashMatch) {
      const dashboardId = dashMatch[1];
      const rest = dashMatch[2] ?? "";

      if (method === "GET" && rest === "") {
        return handle(async () => {
          const meta = await store.getDashboard(dashboardId);
          const head = await store.getHead(dashboardId);
          if (!meta || !head) return json(res, 404, { error: "dashboard not found" });
          json(res, 200, { layout: head.layout, meta });
        });
      }
      if (method === "DELETE" && rest === "") {
        return handle(async () => {
          await store.deleteDashboard(dashboardId);
          json(res, 200, { ok: true });
        });
      }
      if (method === "PATCH" && rest === "/title") {
        return handle(async () => {
          const body = (await parseBody(req)) as { title?: string };
          await store.renameDashboard(dashboardId, String(body.title ?? "Untitled"));
          json(res, 200, { ok: true });
        });
      }
      if (method === "POST" && rest === "/refine") {
        return handle(async () => {
          const body = (await parseBody(req)) as RefineRequest & { requestId?: string };
          const instruction = String(body.prompt ?? "").trim();
          if (instruction.length === 0) return json(res, 400, { error: "missing prompt" });
          json(
            res,
            200,
            await svc.refineDashboard(dashboardId, userId, instruction, body.requestId ?? newId("req"))
          );
        });
      }
      if (method === "PATCH" && rest === "/layout") {
        return handle(async () => {
          const body = (await parseBody(req)) as PatchLayoutRequest;
          json(res, 200, await svc.applyLayoutOps(dashboardId, userId, body.ops ?? [], body.label ?? "Layout edited"));
        });
      }
      if (method === "GET" && rest === "/checkpoints") {
        return handle(async () =>
          json(res, 200, { checkpoints: await store.listCheckpoints(dashboardId) })
        );
      }
      const restoreMatch = /^\/checkpoints\/([^/]+)\/restore$/.exec(rest);
      if (method === "POST" && restoreMatch) {
        return handle(async () =>
          json(res, 200, await svc.restoreCheckpoint(dashboardId, restoreMatch[1], userId))
        );
      }
      const forkMatch = /^\/checkpoints\/([^/]+)\/fork$/.exec(rest);
      if (method === "POST" && forkMatch) {
        return handle(async () => {
          const source = await store.getCheckpoint(forkMatch[1]);
          if (!source || source.dashboardId !== dashboardId) {
            return json(res, 404, { error: "checkpoint not found" });
          }
          const newId2 = await svc.forkDashboard({ sourceCheckpoint: source, newOwner: userId });
          json(res, 200, { dashboardId: newId2 } satisfies ForkResponse);
        });
      }
      if (method === "POST" && rest === "/share") {
        return handle(async () => {
          const body = (await parseBody(req)) as ShareRequest;
          const mode = body.mode === "snapshot" ? "snapshot" : "live";
          const token = await svc.shareDashboard(dashboardId, userId, mode);
          json(res, 200, { token, url: `/s/${token}`, mode });
        });
      }
    }

    json(res, 404, { error: "not found" });
    return true;
  };
}

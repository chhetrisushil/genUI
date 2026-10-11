import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// ── Every route that lets a VIEWER read a dashboard consults the snapshot constraint ─────────────
// A SNAPSHOT link freezes ONE checkpoint, and resolves to `review` — the same level a live review
// link has — so the level alone cannot tell the two apart. `access.resolveShareAccess` carries the
// constraint (`frozenCheckpointId`) and `access.requireView(resolved, policy)` is the only view
// gate: it forces a route to say how it treats a snapshot recipient (serve only the frozen
// checkpoint, refuse, or the comment exemption). This guard reads the router's source and fails
// when a route reaches dashboard content any other way: a bare `canView`, a missing/unknown policy,
// a view-gated route that is not in the reviewed table, or a table entry that is no longer a route.

const ROUTER = path.resolve(__dirname, "routes.ts");

type Gate = string; // "view:<policy>" | "edit" | "manage" | "comment"

/** The access gates each router branch (`if (method === ... )`) takes, keyed by its condition. */
function routeGates(source: string): { gates: Record<string, Gate[]>; problems: string[] } {
  const sf = ts.createSourceFile("routes.ts", source, ts.ScriptTarget.Latest, true);
  const gates: Record<string, Gate[]> = {};
  const problems: string[] = [];
  const POLICIES = new Set(["frozen-aware", "refuse-frozen", "exempt-comments"]);
  const scanCalls = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const text = node.expression.getText(sf);
      if (text === "access.canView") problems.push(`bare access.canView at ${pos(node)}`);
      if (text === "access.requireView") {
        const p = node.arguments[1];
        if (p === undefined || !ts.isStringLiteralLike(p) || !POLICIES.has(p.text))
          problems.push(`requireView without a literal policy at ${pos(node)}`);
      }
    }
    ts.forEachChild(node, scanCalls);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isIfStatement(node)) {
      const cond = node.expression.getText(sf).replace(/\s+/g, " ");
      if (/\bmethod === "[A-Z]+"/.test(cond)) {
        const body = node.thenStatement.getText(sf);
        const found: Gate[] = [];
        for (const m of body.matchAll(
          /access\.requireView\([^,]+,\s*"([a-z-]+)"|access\.(canEdit|canManage|canComment)\(/g
        ))
          found.push(m[1] !== undefined ? `view:${m[1]}` : (m[2] as string).slice(3).toLowerCase());
        if (found.length > 0) gates[cond] = [...new Set(found)].sort();
        return; // a route's own nested ifs are not routes
      }
    }
    ts.forEachChild(node, visit);
  };
  const pos = (n: ts.Node) => `line ${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
  scanCalls(sf);
  visit(sf);
  return { gates, problems };
}

// The reviewed table of every router branch that serves a viewer (view gate) with its policy.
// Branches gated by canEdit/canManage only are write routes (a snapshot recipient is `review`).
const EXPECTED_VIEW_ROUTES: Record<string, string> = {
  'method === "GET" && a2uiViewMatch': "view:frozen-aware",
  'method === "POST" && a2uiActionMatch': "view:refuse-frozen",
  'method === "POST" && path === "/api/hydrate"': "view:refuse-frozen",
  'method === "GET" && expServeMatch': "view:refuse-frozen",
  'method === "POST" && expConvertMatch': "view:refuse-frozen",
  'method === "GET" && expResultsMatch': "view:refuse-frozen",
  'method === "GET" && rest === ""': "view:frozen-aware",
  'method === "POST" && rest === "/ask"': "view:refuse-frozen",
  'method === "POST" && rest === "/respond"': "view:refuse-frozen",
  'method === "GET" && rest === "/checkpoints"': "view:frozen-aware",
  'method === "GET" && rest === "/chat"': "view:refuse-frozen",
  'method === "GET" && rest === "/agent-surface"': "view:refuse-frozen",
  'method === "GET" && rest === "/comments"': "view:exempt-comments",
  'method === "GET" && rest === "/experiments"': "view:refuse-frozen",
};
// Comment writes: user-authored review text (the ruling is commented at GET /comments).
const EXPECTED_COMMENT_ROUTES = [
  'method === "POST" && rest === "/comments"',
  'method === "POST" && commentOpMatch',
  'method === "DELETE" && commentDelMatch',
];

describe("dashboard routes consult the snapshot constraint", () => {
  const { gates, problems } = routeGates(fs.readFileSync(ROUTER, "utf8"));

  it("no bare canView and every requireView names a literal policy", () => {
    expect(problems).toEqual([]);
  });

  it("the view-gated routes are exactly the reviewed table, each with its policy", () => {
    const actual = Object.fromEntries(
      Object.entries(gates)
        .filter(([, g]) => g.some((x) => x.startsWith("view:")))
        .map(([k, g]) => [k, g.filter((x) => x.startsWith("view:")).join(",")])
    );
    expect(actual).toEqual(EXPECTED_VIEW_ROUTES);
  });

  it("the comment routes are the only comment-gated reads outside the view table", () => {
    const comment = Object.entries(gates)
      .filter(([, g]) => g.includes("comment") && !g.some((x) => x.startsWith("view:")))
      .map(([k]) => k)
      .sort();
    expect(comment).toEqual([...EXPECTED_COMMENT_ROUTES].sort());
  });

  // Prove the guard fires: each synthetic router below is what a careless new route looks like.
  const wrap = (route: string) => `if (${route}) { return handle(async () => { ${"BODY"} }); }`;
  it("fires on a route that gates with a bare canView", () => {
    const src = wrap('method === "GET" && rest === "/new"').replace(
      "BODY",
      "access.requireAccess(access.canView(level));"
    );
    expect(routeGates(src).problems.length).toBe(1);
  });
  it("fires on a requireView without a policy or with an unknown one", () => {
    const none = wrap('method === "GET" && rest === "/n"').replace(
      "BODY",
      "access.requireView(resolved);"
    );
    const bad = wrap('method === "GET" && rest === "/n"').replace(
      "BODY",
      'access.requireView(resolved, "whatever");'
    );
    expect(routeGates(none).problems.length).toBe(1);
    expect(routeGates(bad).problems.length).toBe(1);
  });
  it("lists a new view-gated route so the table comparison fails until it is reviewed", () => {
    const src = wrap('method === "GET" && rest === "/new"').replace(
      "BODY",
      'access.requireView(resolved, "frozen-aware");'
    );
    expect(Object.keys(routeGates(src).gates)).toEqual(['method === "GET" && rest === "/new"']);
    expect(EXPECTED_VIEW_ROUTES['method === "GET" && rest === "/new"']).toBeUndefined();
  });
});

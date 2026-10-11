import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// ── Every route that lets a VIEWER read a dashboard consults the snapshot constraint ─────────────
// A SNAPSHOT link freezes ONE checkpoint, and resolves to `review` — the same level a live review
// link has — so the level alone cannot tell the two apart. `access.resolveShareAccess` carries the
// constraint (`frozenCheckpointId`) and `access.requireView(resolved, policy)` is the only view
// gate: it forces a route to say how it treats a snapshot recipient (serve only the frozen
// checkpoint, refuse, or the comment exemption). This guard reads the source and fails when:
//  - a route reaches dashboard content any other way: a bare `canView`, a missing/unknown policy,
//    a view-gated route that is not in the reviewed table, or a table entry that is no longer a
//    route (routes.ts);
//  - the same call rules are broken in ANY other file under app/http/ (the SSE fan-out included);
//  - a "frozen-aware" route calls a live-data entry point (hydrate*, serveDashboard,
//    transientHydrate): a frozen view serves STORED data and never runs a provider (this check is
//    syntactic: the behavioural proof is the integration test that tampers the stored snapshot);
//  - a file under app/http/ other than the router, or under app/mcp/, touches the share-token
//    machinery (getShare, resolveShareAccess, `shareToken`, ...) without being in the reviewed list.

const HTTP_DIR = __dirname;
const MCP_DIR = path.resolve(__dirname, "..", "mcp");
const ROUTER = path.resolve(HTTP_DIR, "routes.ts");

/** Non-test source files directly under `dir`. */
const sourcesIn = (dir: string): string[] =>
  fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f) => path.join(dir, f));

/** The live-data entry points a frozen view must never call. */
const LIVE_DATA_CALL = /^(hydrate\w*|serveDashboard|transientHydrate|liveViewerData)$/;
/** The one wrapper allowed inside a frozen-aware route, and only in the ELSE branch of an
 * `if (frozen !== undefined)` (the live viewer's branch). It also throws for a frozen access. */
const LIVE_WRAPPER = "liveViewerData";
const FROZEN_TEST = /^frozen !== undefined$/;

function liveDataCalls(node: ts.Node, sf: ts.SourceFile): string[] {
  const found: string[] = [];
  const walk = (n: ts.Node, inLiveBranch = false): void => {
    if (ts.isIfStatement(n) && FROZEN_TEST.test(n.expression.getText(sf).replace(/\s+/g, " "))) {
      walk(n.expression, inLiveBranch);
      walk(n.thenStatement, false);
      if (n.elseStatement) walk(n.elseStatement, true);
      return;
    }
    if (ts.isCallExpression(n)) {
      const callee = ts.isPropertyAccessExpression(n.expression)
        ? n.expression.name.text
        : ts.isIdentifier(n.expression)
          ? n.expression.text
          : "";
      if (LIVE_DATA_CALL.test(callee) && !(callee === LIVE_WRAPPER && inLiveBranch))
        found.push(callee);
    }
    ts.forEachChild(n, (c) => walk(c, inLiveBranch));
  };
  walk(node);
  return found;
}

/** Bare `canView` / unpoliced `requireView` anywhere in a source file (not only the router). */
function gateProblems(source: string, name: string): string[] {
  return routeGates(source, name).problems;
}

/** The share-token entry points: a file naming one resolves access from a share link. */
const SHARE_ENTRY =
  /\b(resolveShareAccess|resolveAccess|getShare|listShares|shareToken|share_links|share_recipients)\b|x-share-token/;
/** Files outside the router reviewed to touch the share-token machinery (with why). */
const REVIEWED_SHARE_FILES: Record<string, string> = {};

function shareEntryFiles(): string[] {
  return [...sourcesIn(HTTP_DIR), ...sourcesIn(MCP_DIR)]
    .filter((f) => f !== ROUTER)
    .filter((f) => SHARE_ENTRY.test(fs.readFileSync(f, "utf8")))
    .map((f) => path.relative(path.resolve(__dirname, ".."), f));
}

type Gate = string; // "view:<policy>" | "edit" | "manage" | "comment"

/** The access gates each router branch (`if (method === ... )`) takes, keyed by its condition. */
function routeGates(
  source: string,
  name = "routes.ts"
): { gates: Record<string, Gate[]>; problems: string[] } {
  const sf = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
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
        if (found.includes("view:frozen-aware"))
          for (const callee of liveDataCalls(node.thenStatement, sf))
            problems.push(`frozen-aware route (${cond}) calls ${callee}`);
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

describe("every file under app/http/ obeys the gate rules", () => {
  for (const f of sourcesIn(HTTP_DIR))
    it(`${path.basename(f)}: no bare canView, no unpoliced requireView, no live call in a frozen-aware route`, () => {
      expect(gateProblems(fs.readFileSync(f, "utf8"), f)).toEqual([]);
    });
  it("the file walk is not vacuous: the router and the SSE fan-out are both scanned", () => {
    const names = sourcesIn(HTTP_DIR).map((f) => path.basename(f));
    expect(names).toContain("routes.ts");
    expect(names).toContain("sse.ts");
  });
});

describe("share-token entry points outside the router are reviewed", () => {
  it("only the reviewed files (none in app/mcp/) touch the share-token machinery", () => {
    const reviewedOnly = shareEntryFiles().filter((f) => !(f in REVIEWED_SHARE_FILES));
    expect(reviewedOnly).toEqual([]);
  });
  it("fires: a new file under app/http or app/mcp naming a share-token entry point is flagged", () => {
    expect(SHARE_ENTRY.test("const r = await resolveShareAccess(u, d, t);")).toBe(true);
    expect(SHARE_ENTRY.test('req.headers["x-share-token"]')).toBe(true);
    expect(SHARE_ENTRY.test("const x = 1;")).toBe(false);
  });
  it("the MCP surface serves published links only: no share-token machinery in app/mcp/", () => {
    expect(shareEntryFiles().filter((f) => f.startsWith("mcp/"))).toEqual([]);
  });
});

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
  it("fires on a frozen-aware route that calls a live-data entry point", () => {
    for (const call of [
      "svc.hydrateAll(head, userId)",
      "hydrateThing()",
      "serveDashboard({})",
      "transientHydrate({})",
    ]) {
      const src = wrap('method === "GET" && rest === "/new"').replace(
        "BODY",
        `access.requireView(resolved, "frozen-aware"); await ${call};`
      );
      expect(routeGates(src).problems.length, call).toBe(1);
    }
    // liveViewerData: allowed only in the else branch of `if (frozen !== undefined)`
    const body = (inner: string) =>
      wrap('method === "GET" && rest === "/new"').replace(
        "BODY",
        `const frozen = access.requireView(resolved, "frozen-aware"); ${inner}`
      );
    const okSrc = body(
      "if (frozen !== undefined) { data = 1; } else { data = await liveViewerData(resolved, h, u); }"
    );
    expect(routeGates(okSrc).problems).toEqual([]);
    for (const bad of [
      "const d = await liveViewerData(resolved, h, u);",
      "if (frozen !== undefined) { await liveViewerData(resolved, h, u); }",
    ])
      expect(routeGates(body(bad)).problems, bad).toEqual([
        'frozen-aware route (method === "GET" && rest === "/new") calls liveViewerData',
      ]);
    // a refuse-frozen route may hydrate: a snapshot recipient never reaches it
    const live = wrap('method === "POST" && rest === "/new"').replace(
      "BODY",
      'access.requireView(resolved, "refuse-frozen"); await svc.hydrateAll(head, u);'
    );
    expect(routeGates(live).problems).toEqual([]);
  });
});

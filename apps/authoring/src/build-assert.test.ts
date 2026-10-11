import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

// The build assertion (scripts/assert-build.mjs) is plain ESM beside the build, so it is loaded
// dynamically; `pnpm build` runs it against dist/ after `vite build`.
interface Assertion {
  problemsOf(files: Record<string, string>, log?: string): string[];
}
const load = async (): Promise<Assertion> =>
  (await import(
    pathToFileURL(resolve(__dirname, "../scripts/assert-build.mjs")).href
  )) as Assertion;

describe("assert-build", () => {
  it("passes clean chunks (a CSS :hover and a minified `node:x` fragment are not Node builtins)", async () => {
    const { problemsOf } = await load();
    expect(
      problemsOf({
        "a.js": 'const s="a.node:hover{color:red}";let q={node:e,node:t};export{s,q}',
        "b.js": "const inv = x.inventory.handles;",
      })
    ).toEqual([]);
  });

  it("fires on a Node builtin, on Vite's browser-external stub and on the externalized warning", async () => {
    const { problemsOf } = await load();
    expect(problemsOf({ "m.js": 'import{createHash}from"node:crypto";' })[0]).toMatch(
      /Node builtin.*node:crypto/
    );
    expect(problemsOf({ "m.js": "x=__vite-browser-external;" })[0]).toMatch(/browser-external/);
    expect(
      problemsOf(
        {},
        'Module "node:crypto" has been externalized for browser compatibility, imported by "alias.js"'
      )
    ).toHaveLength(1);
  });

  it("fires on provider content: a domain tool id, a Named reshaper key, a reshape script", async () => {
    const { problemsOf } = await load();
    expect(problemsOf({ "m.js": 'bind("sales.summary")' })[0]).toMatch(/domain tool id/);
    expect(problemsOf({ "m.js": 'k="sales.summary|metric_card"' }).join()).toMatch(
      /Named reshaper/
    );
    expect(problemsOf({ "m.js": "return input.rows.map(f)" })[0]).toMatch(/reshape script/);
  });
});

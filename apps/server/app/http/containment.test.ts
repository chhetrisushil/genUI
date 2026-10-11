import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isInside, realInside, resolveInside } from "./containment";

let tmp: string;
let dist: string;

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "containment-")));
  dist = path.join(tmp, "dist");
  fs.mkdirSync(dist);
  fs.mkdirSync(`${dist}-x`);
  fs.writeFileSync(path.join(dist, "ok.txt"), "ok");
  fs.writeFileSync(path.join(`${dist}-x`, "evil.txt"), "evil");
  fs.symlinkSync(path.join(`${dist}-x`, "evil.txt"), path.join(dist, "link.txt"));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("containment", () => {
  it("is separator-aware: a sibling sharing the root as a name prefix is outside", () => {
    expect(isInside(dist, `${dist}-x/evil.txt`)).toBe(false);
    expect(resolveInside(dist, "../dist-x/evil.txt")).toBeNull();
    expect(resolveInside(dist, "../secret")).toBeNull();
    expect(resolveInside(dist, "ok.txt")).toBe(path.join(dist, "ok.txt"));
    expect(resolveInside(dist, "")).toBe(dist);
  });

  it("realInside rejects a symlink out of the root, accepts a real file, rejects a missing one", async () => {
    expect(await realInside(dist, path.join(dist, "ok.txt"))).toBe(path.join(dist, "ok.txt"));
    expect(await realInside(dist, path.join(dist, "link.txt"))).toBeNull();
    await expect(realInside(dist, path.join(dist, "missing"))).rejects.toThrow();
  });
});

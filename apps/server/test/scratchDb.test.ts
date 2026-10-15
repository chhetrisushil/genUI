import { createRequire } from "node:module";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createScratchPair } from "./integrationGlobalSetup";
import { UNIT_NO_DB_URL } from "./unitDbBackstop";

const { sweepWith, parseOwner } = createRequire(__filename)("./scratchDb.cjs") as {
  sweepWith: (
    tag: string,
    deps: {
      list: (tag: string) => Promise<string[]>;
      isAlive: (pid: number) => boolean;
      drop: (name: string) => Promise<void>;
    }
  ) => Promise<string[]>;
  parseOwner: (pid?: string) => number;
};

describe("scratchDb sweep: ownership by the OWNER pid in the name", () => {
  it("drops only the dead-owner database and keeps the live-owner one", async () => {
    const live = 4242;
    const dead = 4343;
    const names = [`genui_intl_${live}_aaaaaa`, `genui_intl_${dead}_bbbbbb`];
    const dropped: string[] = [];
    const out = await sweepWith("intl", {
      list: async () => names,
      isAlive: (pid) => pid === live,
      drop: async (n) => void dropped.push(n),
    });
    expect(out).toEqual([`genui_intl_${dead}_bbbbbb`]);
    expect(dropped).toEqual([`genui_intl_${dead}_bbbbbb`]);
  });

  it("ignores names that do not match the tag's pattern (never the dev databases)", async () => {
    const drop = vi.fn();
    const out = await sweepWith("intl", {
      list: async () => [
        "genui_loom",
        "genui_domain",
        "genui_intl_x_aaaaaa",
        "genui_intd_1_aaaaaa",
      ],
      isAlive: () => false,
      drop,
    });
    expect(out).toEqual([]);
    expect(drop).not.toHaveBeenCalled();
  });

  it("the owner pid is the caller's, not the helper's: a live pid passed to create survives a sweep", () => {
    expect(parseOwner(String(process.pid))).toBe(process.pid);
    expect(parseOwner(undefined)).toBe(process.ppid);
    expect(() => parseOwner("abc")).toThrow(/bad owner pid/);
    expect(() => parseOwner("0")).toThrow(/bad owner pid/);
  });
});

describe("integration globalSetup lifecycle (injected helper, no database)", () => {
  function fakeHelper() {
    const calls: string[][] = [];
    let n = 0;
    const run = (...args: string[]): string => {
      calls.push(args);
      if (args[0] === "create") {
        n += 1;
        const name = `genui_${args[1]}_${args[2]}_abcde${n}`;
        return JSON.stringify({ name, url: `postgres://u@127.0.0.1:5433/${name}` });
      }
      return "[]";
    };
    return { run, calls };
  }

  it("overrides all four env vars to the scratch names, creating with the OWNER pid", () => {
    const { run, calls } = fakeHelper();
    const env: Record<string, string | undefined> = {
      DATABASE_URL_LOOM: "postgres://u@127.0.0.1:5433/genui_loom",
      TEST_DATABASE_URL_DOMAIN: "postgres://u@127.0.0.1:5433/genui_domain",
    };
    createScratchPair(run, env, "777");
    expect(env.TEST_DATABASE_URL_LOOM).toMatch(/\/genui_intl_777_/);
    expect(env.DATABASE_URL_LOOM).toBe(env.TEST_DATABASE_URL_LOOM);
    expect(env.TEST_DATABASE_URL_DOMAIN).toMatch(/\/genui_intd_777_/);
    expect(env.DATABASE_URL_DOMAIN).toBe(env.TEST_DATABASE_URL_DOMAIN);
    expect(calls.filter((c) => c[0] === "create").map((c) => c[2])).toEqual(["777", "777"]);
  });

  it("teardown drops the pair, once", () => {
    const { run, calls } = fakeHelper();
    const env: Record<string, string | undefined> = {};
    const teardown = createScratchPair(run, env, "1");
    teardown();
    teardown();
    const drops = calls.filter((c) => c[0] === "drop").map((c) => c[1]);
    expect(drops).toEqual([
      expect.stringMatching(/^genui_intl_1_/),
      expect.stringMatching(/^genui_intd_1_/),
    ]);
  });

  it("drops the loom scratch and rethrows when the domain one cannot be created", () => {
    const calls: string[][] = [];
    const run = (...args: string[]): string => {
      calls.push(args);
      if (args[0] === "create" && args[1] === "intd") throw new Error("boom");
      if (args[0] === "create")
        return JSON.stringify({
          name: "genui_intl_1_abcdef",
          url: "postgres://u@h/genui_intl_1_abcdef",
        });
      return "[]";
    };
    expect(() => createScratchPair(run, {}, "1")).toThrow("boom");
    expect(calls).toContainEqual(["drop", "genui_intl_1_abcdef"]);
  });
});

describe("integration setup file and the unit backstop", () => {
  it("the unit backstop pointed every DB URL at the unreachable address", () => {
    for (const k of [
      "DATABASE_URL_LOOM",
      "DATABASE_URL_DOMAIN",
      "TEST_DATABASE_URL_LOOM",
      "TEST_DATABASE_URL_DOMAIN",
    ])
      expect(process.env[k]).toBe(UNIT_NO_DB_URL);
  });

  it("process.loadEnvFile does not override a variable that is already set", () => {
    const before = process.env.DATABASE_URL_LOOM;
    try {
      process.loadEnvFile(path.resolve(__dirname, "../../../.env"));
    } catch {
      // no .env here: nothing to override, which is the point
    }
    expect(process.env.DATABASE_URL_LOOM).toBe(before);
  });

  it("the setup file throws on a dev URL and accepts a scratch pair", async () => {
    const keys = [
      "TEST_DATABASE_URL_LOOM",
      "DATABASE_URL_LOOM",
      "TEST_DATABASE_URL_DOMAIN",
      "DATABASE_URL_DOMAIN",
    ];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      for (const k of keys)
        process.env[k] =
          `postgres://u@127.0.0.1:5433/${k.includes("LOOM") ? "genui_loom" : "genui_domain"}`;
      vi.resetModules();
      await expect(import("./integrationSetupFile")).rejects.toThrow(/refuses to boot/);
      for (const k of keys)
        process.env[k] =
          `postgres://u@127.0.0.1:5433/genui_${k.includes("LOOM") ? "intl" : "intd"}_1_abcdef`;
      vi.resetModules();
      await expect(import("./integrationSetupFile")).resolves.toBeDefined();
    } finally {
      for (const k of keys) process.env[k] = saved[k];
      vi.resetModules();
    }
  });
});

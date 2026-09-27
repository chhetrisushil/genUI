import { describe, expect, it } from "vitest";
import { FindingLog } from "./findingLog";

describe("FindingLog — one line per (dashboard, handle, code) per window, not one per refresh", () => {
  it("logs a finding once, again only after the window, and each distinct code/handle on its own", () => {
    let now = 0;
    const lines: string[] = [];
    const log = new FindingLog({ windowMs: 60_000, clock: () => now, sink: (l) => lines.push(l) });
    const f = { code: "output-contract-drift", severity: "error" as const, message: "m" };
    for (let i = 0; i < 50; i++) log.report("dash", "OPQ_1", f); // 50 refreshes
    expect(lines).toHaveLength(1);
    log.report("dash", "OPQ_2", f); // another handle
    log.report("dash", "OPQ_1", { ...f, code: "reshape-failed" }); // another code
    log.report("other", "OPQ_1", f); // another dashboard
    expect(lines).toHaveLength(4);
    now = 59_999;
    log.report("dash", "OPQ_1", f);
    expect(lines).toHaveLength(4);
    now = 60_000;
    log.report("dash", "OPQ_1", f);
    expect(lines).toHaveLength(5);
    expect(lines[0]).toContain("output-contract-drift");
  });

  it("ignores warnings and stays bounded", () => {
    const lines: string[] = [];
    const log = new FindingLog({
      windowMs: 60_000,
      clock: () => 0,
      sink: (l) => lines.push(l),
      max: 2,
    });
    log.report("d", "h", { code: "w", severity: "warn", message: "" });
    expect(lines).toHaveLength(0);
    const e = { code: "e", severity: "error" as const, message: "" };
    log.report("d", "h1", e);
    log.report("d", "h2", e);
    log.report("d", "h3", e); // evicts h1
    log.report("d", "h1", e); // forgotten, so logged again
    expect(lines).toHaveLength(4);
    expect(log.size).toBeLessThanOrEqual(2);
  });
});

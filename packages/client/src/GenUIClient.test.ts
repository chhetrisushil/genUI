import { afterEach, describe, expect, it, vi } from "vitest";
import { GenUIClient } from "./GenUIClient.js";

function stubFetch(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(
    async () => new Response(JSON.stringify({ layout: {} }), { status: 200 })
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("GenUIClient.getDashboard", () => {
  it("reads the head by default", async () => {
    const f = stubFetch();
    await new GenUIClient("http://x").getDashboard("d1");
    expect(f.mock.calls[0]?.[0]).toBe("http://x/api/dashboards/d1");
  });

  it("reads a checkpoint's Experience through ?checkpointId=", async () => {
    const f = stubFetch();
    await new GenUIClient("http://x").getDashboard("d1", { checkpointId: "c0" });
    expect(f.mock.calls[0]?.[0]).toBe("http://x/api/dashboards/d1?checkpointId=c0");
  });

  it("encodes an id and a checkpoint id that need it, so neither can add a query or a path", async () => {
    const f = stubFetch();
    await new GenUIClient("http://x").getDashboard("a/b?c=1#x", { checkpointId: "p&q=1 2" });
    expect(f.mock.calls[0]?.[0]).toBe(
      "http://x/api/dashboards/a%2Fb%3Fc%3D1%23x?checkpointId=p%26q%3D1%202"
    );
  });

  it("still carries timeoutMs beside a checkpoint id", async () => {
    const f = stubFetch();
    await new GenUIClient("http://x").getDashboard("d1", { checkpointId: "c0", timeoutMs: 5000 });
    expect(f.mock.calls[0]?.[0]).toBe("http://x/api/dashboards/d1?checkpointId=c0");
    expect((f.mock.calls[0]?.[1] as { signal?: AbortSignal }).signal).toBeDefined();
  });
});

describe("GenUIClient — reads", () => {
  it("carry no abort signal (only writes are bounded)", async () => {
    const fetchMock = vi.fn(async (_u: string, _i: { signal?: AbortSignal }) => ({
      ok: true,
      json: async () => ({}),
    }));
    vi.stubGlobal("fetch", fetchMock);
    await new GenUIClient("").listDashboards();
    expect(fetchMock.mock.calls[0]?.[1].signal).toBeUndefined();
  });
});

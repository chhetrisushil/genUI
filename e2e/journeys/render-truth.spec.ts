import * as fs from "node:fs";
import * as path from "node:path";
import { type Page, expect, test } from "@playwright/test";
import { signInIfAsked, waitForHydrated } from "../helpers";

// ── Does the generated dashboard actually LOOK right? ────────────────────────
//
// Every other journey asserts that widgets EXIST and hydrate. None of them can
// tell the difference between a chart and an empty box the size of a chart —
// and that is the shape the real failure takes. A single NaN in a path's `d`
// makes an SVG render nothing at all: no error, no warning, correct element
// count, blank rectangle. `toHaveCount(6)` passes.
//
// ── Why this is not toHaveScreenshot() ───────────────────────────────────────
//
// Pixel baselines were the plan, and they do not work here yet. Two things
// block them, and only one is about tooling:
//
//   1. THE DATA MOVES. scripts/seed-domain.sql anchors orders on `now()::date`,
//      and the server resolves `$now-30d` against the real clock at hydrate
//      time. So every chart's marks and every axis label change daily. A
//      committed baseline would go red every night for no reason, and masking
//      the plot area to stop that leaves a screenshot of the frame border.
//
//      Unblocking it means BOTH a fixed seed anchor and a server clock the test
//      can pin — the second is a production seam added for tests, so it is a
//      deliberate decision rather than something to slip in here.
//
//   2. BASELINES ARE PER-PLATFORM, and there is no Linux available to generate
//      them on (no Docker), so a macOS set would be unusable to CI. This one is
//      merely logistics — one CI run with --update-snapshots fixes it — but it
//      is pointless until (1) is solved.
//
// So what this file asserts is everything a screenshot would have caught that
// does NOT depend on either: whether marks were drawn at all, whether geometry
// stays inside the grid, whether a long title truncates instead of stretching
// its widget, whether the grid mirrors, and whether the same plan renders the
// same way twice. It runs everywhere, every time, and never flakes on a date.

const CORPUS_DIR = path.resolve(__dirname, "../../apps/server/test/corpus/plans");

const VALID: { name: string }[] = fs
  .readdirSync(CORPUS_DIR)
  .filter((f) => f.endsWith(".json"))
  .map((f) => JSON.parse(fs.readFileSync(path.join(CORPUS_DIR, f), "utf8")))
  .filter((e: { label: string }) => e.label === "valid")
  .sort((a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name));

async function generate(
  page: Page,
  name: string,
  locale = "",
  generateLabel = "Generate"
): Promise<void> {
  await page.goto(locale === "" ? "/" : `/?locale=${locale}`);
  // Only pick a user when the picker is actually up. A test that generates
  // TWICE is already signed in the second time, and the picker is replaced by
  // the header's user select — so an unconditional click waits for a button
  // that will never appear and the test dies a minute later at the next step.
  // WAIT for one of the two first: the shell paints nothing until its bootstrap
  // settles, and a one-shot isVisible() there read "signed in" on a slow paint.
  await signInIfAsked(page);
  const input = page.getByRole("textbox").first();
  await expect(input).toBeVisible();
  await input.fill(`corpus:${name}`);
  await page.getByRole("button", { name: generateLabel, exact: true }).click();
  await expect(page).toHaveURL(/#\/d\//, { timeout: 30_000 });
  // Charts draw after their data arrives; without this the marks are legitimately
  // absent and every assertion below would be measuring a loading state. (This was
  // `[class*=loading]`, which no widget carries: the wait matched nothing and passed
  // at once.)
  await waitForHydrated(page);
  await expect(page.locator("widget-frame .error")).toHaveCount(0);
}

interface Mark {
  widget: string;
  tag: string;
  /** Path geometry, or "" for marks that carry none. */
  d: string;
  width: number;
  height: number;
}

/** Every drawn mark in the dashboard, with the widget it belongs to. */
async function marks(page: Page): Promise<Mark[]> {
  return page.locator("widget-frame").evaluateAll((frames) =>
    frames.flatMap((frame) => {
      const widget = frame.getAttribute("aria-label") ?? "?";
      const roots: (Element | ShadowRoot)[] = [frame.shadowRoot ?? frame];
      const found: Mark[] = [];
      while (roots.length > 0) {
        const root = roots.pop() as ParentNode;
        for (const el of Array.from(root.querySelectorAll("*"))) {
          const sr = (el as HTMLElement).shadowRoot;
          if (sr) roots.push(sr);
          if (!["path", "rect", "circle", "line", "polyline"].includes(el.tagName)) continue;
          const box = (el as SVGGraphicsElement).getBoundingClientRect();
          found.push({
            widget,
            tag: el.tagName,
            d: el.getAttribute("d") ?? "",
            width: box.width,
            height: box.height,
          });
        }
      }
      return found;
    })
  );
}

test.describe("marks are actually drawn", () => {
  for (const entry of VALID) {
    test(`${entry.name} draws finite geometry, not NaN`, async ({ page }) => {
      await generate(page, entry.name);
      const all = await marks(page);

      // A NaN anywhere in a path silently voids the WHOLE path — the browser
      // stops parsing at the bad token and draws nothing from there on. It is
      // the single most common way a generated chart becomes an empty box.
      const broken = all.filter((m) => /NaN|Infinity|undefined|null/i.test(m.d));
      expect(
        broken.map((m) => `${m.widget}: <${m.tag} d="${m.d.slice(0, 80)}">`).join("\n") || "none"
      ).toBe("none");

      // Any path present must actually command the pen somewhere.
      for (const m of all.filter((x) => x.d !== "")) {
        expect(m.d, `${m.widget}: a path with no drawing command`).toMatch(/[MmLlCcQqAaHhVv]/);
      }
    });
  }

  // The failure this whole file exists for: a widget that hydrated, reports
  // ready, occupies its cell, and has drawn nothing inside it.
  //
  // Which widgets to check comes from the PLAN, not from the DOM. Deriving it
  // from the rendered markup would ask the thing under test whether it worked —
  // a chart that drew nothing has no <svg> either, so it would simply drop out
  // of the list and the test would pass.
  test("no chart is an empty box where marks should be", async ({ page }) => {
    await generate(page, "max-components");
    const plan = JSON.parse(
      fs.readFileSync(path.join(CORPUS_DIR, "max-components.json"), "utf8")
    ) as { plan: { components: { type: string; title: string }[] } };
    const charts = plan.plan.components
      .filter((c) => c.type === "timeseries_chart" || c.type === "bar_chart")
      .map((c) => c.title);
    expect(charts.length).toBeGreaterThan(0);

    const all = await marks(page);
    const drawn = new Set(all.filter((m) => m.width > 0 && m.height > 0).map((m) => m.widget));
    for (const title of charts) {
      expect(drawn.has(title), `"${title}" is a chart that rendered no visible marks`).toBe(true);
    }
  });
});

test.describe("charts stay inside their cards", () => {
  // A chart sizes to its frame body. If anything outside the frame overrides the frame's own
  // flex-column layout (an outer rule beats \`:host\`), the body loses its definite height and the
  // chart falls back to its aspect ratio — drawn taller than the card and over the widgets below.
  test("every chart's box is within its widget-frame", async ({ page }) => {
    await generate(page, "max-components");
    const boxes = await page.locator("lu-timeseries, lu-bar-chart").evaluateAll((els) =>
      els.map((el) => {
        let frame: Element | null = el;
        while (frame && frame.localName !== "widget-frame")
          frame = frame.parentElement ?? (frame.getRootNode() as ShadowRoot).host ?? null;
        const c = el.getBoundingClientRect();
        const f = frame?.getBoundingClientRect();
        return {
          tag: el.localName,
          chartBottom: Math.round(c.bottom),
          frameBottom: f ? Math.round(f.bottom) : -1,
          chartRight: Math.round(c.right),
          frameRight: f ? Math.round(f.right) : -1,
        };
      })
    );
    expect(boxes.length, "no chart rendered").toBeGreaterThan(0);
    for (const b of boxes) {
      expect(b.frameBottom, `${b.tag} has no widget-frame`).toBeGreaterThan(0);
      expect(b.chartBottom, `${b.tag} overflows its card's bottom`).toBeLessThanOrEqual(
        b.frameBottom + 1
      );
      expect(b.chartRight, `${b.tag} overflows its card's right edge`).toBeLessThanOrEqual(
        b.frameRight + 1
      );
    }
  });
});

test.describe("a lazy widget below the fold", () => {
  // A P2 widget loads when it scrolls into view. Until then the reader must SEE that it is loading:
  // the frame's skeleton fills the body, which it only can while the frame is a flex column (with
  // `display: block` forced on the frame from outside, the skeleton was 0px tall and the card sat
  // empty). And scrolling to it must actually load it, or "lazy" is "never".
  test("shows a skeleton until scrolled to, then loads", async ({ page }) => {
    await generate(page, "max-components");
    // The generation hop seeds every widget's data; a reload is the cold page a reader returns to.
    const asked: string[] = [];
    page.on("request", (r) => {
      if (!r.url().endsWith("/api/hydrate")) return;
      const body = r.postDataJSON() as { requests: { componentId: string }[] };
      asked.push(...body.requests.map((q) => q.componentId));
    });
    await page.reload();
    const frame = page.locator(`widget-frame[aria-label="Regions"]`);
    const skeleton = frame.locator("[data-state=loading]");
    await expect(skeleton).toBeVisible({ timeout: 30_000 });
    const box = await skeleton.boundingBox();
    expect(box?.height ?? 0, "the loading skeleton has no height").toBeGreaterThan(20);
    // Below the fold: the eager widgets were asked for, this one was not.
    await expect.poll(() => asked.includes("by_region"), { timeout: 30_000 }).toBe(true);
    expect(asked).not.toContain("regions");

    await frame.scrollIntoViewIfNeeded();
    await expect(skeleton).toHaveCount(0, { timeout: 30_000 });
    expect(asked).toContain("regions");
    await expect(frame.locator(".error")).toHaveCount(0);
  });
});

/**
 * Bounding boxes for every widget plus the grid that holds them.
 *
 * Read through LOCATORS, not `document.querySelectorAll`. Every widget lives
 * inside `dashboard-canvas`'s shadow root, so a document-level query finds nothing
 * and the whole measurement silently comes back empty — which reads as "this
 * dashboard has no widgets" rather than as a broken helper.
 */
async function layout(page: Page) {
  const gridBox = (await page.locator("dashboard-canvas").boundingBox()) ?? { x: 0, width: 0 };
  const frames = await page.locator("widget-frame").evaluateAll((els) =>
    // A step a wizard is not showing (its host is \`hidden\`) has no box by design.
    els
      .filter((f) => f.closest("[data-widget-id]")?.closest("[hidden]") == null)
      .map((f) => {
        const b = f.getBoundingClientRect();
        const inner = (f.shadowRoot ?? f).querySelector(".body");
        return {
          name: f.getAttribute("aria-label") ?? "?",
          x: Math.round(b.x),
          y: Math.round(b.y),
          w: Math.round(b.width),
          h: Math.round(b.height),
          overflowX: inner ? inner.scrollWidth - inner.clientWidth : 0,
        };
      })
  );
  return { grid: { x: Math.round(gridBox.x), w: Math.round(gridBox.width) }, frames };
}

test.describe("geometry survives the plan the model wrote", () => {
  for (const entry of VALID) {
    test(`${entry.name} stays inside its grid`, async ({ page }) => {
      await generate(page, entry.name);
      const { grid, frames } = await layout(page);
      expect(frames.length).toBeGreaterThan(0);
      for (const f of frames) {
        expect(f.w, `"${f.name}" has no width`).toBeGreaterThan(0);
        expect(f.h, `"${f.name}" has no height`).toBeGreaterThan(0);
        // 1px of slack for sub-pixel rounding in the grid's own borders.
        expect(f.x + f.w, `"${f.name}" hangs off the right of the grid`).toBeLessThanOrEqual(
          grid.x + grid.w + 1
        );
        expect(f.x, `"${f.name}" starts left of the grid`).toBeGreaterThanOrEqual(grid.x - 1);
      }
    });
  }

  // Titles are model prose and the model does not know how wide its widget is.
  // The frame has to absorb that: a long title truncates, it does not push the
  // widget wider than the cell the plan asked for.
  test("an over-long generated title does not stretch its widget", async ({ page }) => {
    await generate(page, "rtl-and-long-titles");
    const { grid, frames } = await layout(page);
    for (const f of frames) {
      expect(f.x + f.w, `"${f.name}" was widened by its title`).toBeLessThanOrEqual(
        grid.x + grid.w + 1
      );
      expect(f.overflowX, `"${f.name}" overflows horizontally`).toBeLessThanOrEqual(1);
    }
  });

  // Two widgets sharing a row must swap sides when the document mirrors. Nothing
  // in the stored plan mentions a direction — the layout is written with logical
  // properties — so this is the check that the mirroring actually reaches the
  // generated grid rather than only the chrome.
  test("a mirrored document mirrors the generated grid too", async ({ page }) => {
    await generate(page, "max-components");
    const ltr = (await layout(page)).frames.slice(0, 2).map((f) => f.x);

    await generate(page, "max-components", "ar", "إنشاء");
    const rtl = (await layout(page)).frames.slice(0, 2).map((f) => f.x);

    // In LTR the first widget of the row starts left of the second; mirrored,
    // that order reverses.
    expect(ltr[0]).toBeLessThan(ltr[1]);
    expect(rtl[0]).toBeGreaterThan(rtl[1]);
  });

  // Rendering the SAME stored plan twice must produce the same picture. A
  // difference here means something in the render path is not a function of the
  // plan — and a layout that moves on its own cannot be regression-tested at all.
  test("the same plan renders identically twice", async ({ page }) => {
    await generate(page, "max-components");
    const first = (await layout(page)).frames.map(({ name, x, y, w, h }) => ({ name, x, y, w, h }));

    await page.reload();
    await waitForHydrated(page);
    const second = (await layout(page)).frames.map(({ name, x, y, w, h }) => ({
      name,
      x,
      y,
      w,
      h,
    }));

    expect(second).toEqual(first);
  });
});

// ── The rendered grid is the Blueprint's grid ────────────────────────────────
// The geometry tests above prove widgets stay INSIDE the grid; none proves each one sits in the
// cell the SERVED Blueprint gave it. A renderer that ignored placement would still pass them.
test.describe("every widget sits where the Blueprint places it", () => {
  for (const entry of VALID) {
    test(`${entry.name} lays every widget where the Blueprint places it`, async ({
      page,
      request,
      baseURL,
    }) => {
      await generate(page, entry.name);
      const id = /#\/d\/([^/?]+)/.exec(page.url())?.[1] as string;
      // The SPA keeps its bearer in memory only; log in over the API (open auth: same user).
      const { token } = (await (
        await request.post(`${baseURL}/api/auth/login`, { data: { userId: "alice" } })
      ).json()) as { token: string };
      const wire = await (
        await request.get(`${baseURL}/api/dashboards/${id}`, {
          headers: { authorization: `Bearer ${token}` },
        })
      ).json();
      type Node = { id?: string; kind?: string; children?: Child[] };
      type Child = Node & {
        node?: Node;
        span?: number;
        row?: number;
        rowSpan?: number;
        column?: number;
      };
      const cells = new Map<
        string,
        { column: number; span: number; row: number; rowSpan: number }
      >();
      // Grid cells ({span,row,rowSpan,column,node}), flex children (a widget or a layout directly)
      // and nested layouts; only a grid cell with an explicit row is placed.
      const walk = (layout: { children?: Child[] }): void => {
        for (const c of layout.children ?? []) {
          const node: Node = c.node ?? c;
          if (node.kind !== undefined) {
            if (c.node !== undefined && node.id !== undefined && c.row !== undefined)
              cells.set(node.id, {
                column: c.column ?? 1,
                span: c.span ?? 1,
                row: c.row,
                rowSpan: c.rowSpan ?? 1,
              });
          } else walk(node);
        }
      };
      walk(wire.blueprint.layout);
      // A wizard view is a flow container: nothing in it is placed.
      if (entry.name === "wizard-view") expect(cells.size).toBe(0);
      else expect(cells.size).toBeGreaterThan(0);
      const drawn = await page.locator("[data-widget-id]").evaluateAll((els) =>
        els.map((el) => {
          const s = getComputedStyle(el);
          return {
            id: (el as HTMLElement).dataset.widgetId,
            gc: s.gridColumnStart,
            gce: s.gridColumnEnd,
            gr: s.gridRowStart,
            gre: s.gridRowEnd,
          };
        })
      );
      // Not vacuous: every placed cell must be matched by a drawn host (an id mismatch between
      // the wire and the DOM would otherwise skip every comparison and pass).
      let matched = 0;
      for (const d of drawn) {
        const cell = cells.get(d.id as string);
        if (cell === undefined) continue;
        matched++;
        expect(d.gc, d.id).toBe(String(cell.column));
        expect(d.gce, d.id).toBe(`span ${cell.span}`);
        expect(d.gr, d.id).toBe(String(cell.row));
        expect(d.gre, d.id).toBe(`span ${cell.rowSpan}`);
      }
      expect(drawn.length).toBeGreaterThan(0);
      expect(matched).toBe(cells.size);
    });
  }
});

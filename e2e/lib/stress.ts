// ── Measuring a rendered page for localization damage ────────────────────────
//
// PRD §27. The presubmit gate checks the ARTIFACT; three of §29's rules cannot
// be decided from one — text overflow, RTL breakage and accessibility need a
// real page, at a real width, in a real locale. This is that stage, and the
// localization check names it explicitly rather than passing quietly.
//
// Structural, not linguistic (§27). It cannot tell you a translation is wrong;
// it tells you the layout stopped working, which is the failure mode a longer
// language actually produces and the one nobody sees while developing in
// English.
//
// ── Why the pseudo-locale carries this ───────────────────────────────────────
//
// Most locales have no translation yet, so rendering them shows English and
// proves nothing about length. `en-XA` is generated from the source catalogue
// and is ~35% longer by construction, which is roughly what German does to
// English — so it exposes the overflow a real translation would cause, before
// anyone has paid for one. `ar` covers the direction half.
//
// Everything below runs INSIDE the page (page.evaluate), so it must be
// self-contained: no imports, no closures over test state.

export interface StressFinding {
  kind:
    | "page-scrolls-sideways"
    | "text-clipped"
    | "control-overflows"
    | "widgets-overlap"
    | "missing-accessible-name";
  detail: string;
  /** A selector-ish path, enough to find the element again. */
  where: string;
}

/**
 * The in-page probe, as a string of source.
 *
 * Passed to `page.evaluate` rather than imported, because it executes in the
 * browser: TypeScript's module wrapper would not survive the trip.
 */
export function stressProbe(): StressFinding[] {
  const findings: StressFinding[] = [];
  // A couple of pixels of slop: sub-pixel layout and scrollbar gutters routinely
  // differ by less than that, and a probe that cries wolf gets switched off.
  const SLOP = 2;

  const describe = (el: Element): string => {
    const tag = el.tagName.toLowerCase();
    const id = el.id !== "" ? `#${el.id}` : "";
    const cls =
      typeof el.className === "string" && el.className !== ""
        ? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}`
        : "";
    const text = (el.textContent ?? "").trim().slice(0, 40);
    return `${tag}${id}${cls}${text === "" ? "" : ` "${text}"`}`;
  };

  /** Every element in the document, including inside shadow roots. */
  const all = (): Element[] => {
    const out: Element[] = [];
    const visit = (root: ParentNode): void => {
      for (const el of Array.from(root.querySelectorAll("*"))) {
        out.push(el);
        const shadow = (el as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot;
        if (shadow) visit(shadow);
      }
    };
    visit(document);
    return out;
  };

  // 1. The whole page sliding sideways is the loudest symptom of a layout that
  //    only ever fitted English.
  const doc = document.documentElement;
  if (doc.scrollWidth > doc.clientWidth + SLOP) {
    findings.push({
      kind: "page-scrolls-sideways",
      detail: `document is ${doc.scrollWidth}px wide in a ${doc.clientWidth}px viewport`,
      where: "html",
    });
  }

  const elements = all();

  for (const el of elements) {
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") continue;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;

    // 2. Text cut off by a container that hides its overflow. `text-overflow:
    //    ellipsis` is a DELIBERATE truncation and not a finding — the author
    //    chose it — so only hidden/clip without an ellipsis counts.
    const hidesX = style.overflowX === "hidden" || style.overflowX === "clip";
    const clipped = el.scrollWidth > el.clientWidth + SLOP;
    // A form field whose value is longer than its box SCROLLS — that is what a
    // field does, and reporting it would fire on every prompt anyone types.
    const scrollsByNature = el.tagName === "INPUT" || el.tagName === "TEXTAREA";
    // The visually-hidden (`.sr-only`) pattern: text for a screen reader, deliberately clipped to a
    // 1px box so nothing is drawn. Nothing on screen is cut off, and the reader still gets it all.
    const visuallyHidden = rect.width <= 1 && rect.height <= 1;
    if (
      hidesX &&
      clipped &&
      !scrollsByNature &&
      !visuallyHidden &&
      style.textOverflow !== "ellipsis" &&
      el.children.length === 0
    ) {
      findings.push({
        kind: "text-clipped",
        detail: `content is ${el.scrollWidth}px in a ${el.clientWidth}px box`,
        where: describe(el),
      });
    }

    // 3. A control whose label no longer fits it. Buttons are sized to their
    //    text in English and are the first thing a longer language breaks.
    const role = el.getAttribute("role");
    const isControl =
      el.tagName === "BUTTON" || el.tagName === "SELECT" || role === "button" || role === "tab";
    if (isControl && clipped && style.textOverflow !== "ellipsis") {
      findings.push({
        kind: "control-overflows",
        detail: `control content is ${el.scrollWidth}px in a ${el.clientWidth}px box`,
        where: describe(el),
      });
    }

    // 4. Anything interactive a screen reader cannot name. Checked here rather
    //    than in the artifact because an accessible name can come from text
    //    content, aria-label, or a referenced element — only the rendered page
    //    knows which.
    if (isControl || el.tagName === "A") {
      const name =
        (el.getAttribute("aria-label") ?? "") +
        (el.getAttribute("title") ?? "") +
        (el.textContent ?? "");
      if (name.trim() === "" && el.getAttribute("aria-labelledby") === null) {
        findings.push({
          kind: "missing-accessible-name",
          detail: `${el.tagName.toLowerCase()} has no text, aria-label or title`,
          where: describe(el),
        });
      }
    }
    if (el.tagName === "svg" && role === "img" && (el.getAttribute("aria-label") ?? "") === "") {
      findings.push({
        kind: "missing-accessible-name",
        detail: "chart exposes role=img with no aria-label",
        where: describe(el),
      });
    }
  }

  // 5. Widgets sitting on top of each other. Restricted to widget frames, which
  //    are siblings in a grid and must never overlap; running it over every
  //    element would report every nested box as a collision.
  const frames = Array.from(document.querySelectorAll("widget-frame, .widget"));
  for (let i = 0; i < frames.length; i++) {
    for (let j = i + 1; j < frames.length; j++) {
      const a = frames[i].getBoundingClientRect();
      const b = frames[j].getBoundingClientRect();
      if (a.width === 0 || b.width === 0) continue;
      const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (overlapX > SLOP && overlapY > SLOP) {
        findings.push({
          kind: "widgets-overlap",
          detail: `overlap of ${Math.round(overlapX)}×${Math.round(overlapY)}px`,
          where: `${describe(frames[i])} / ${describe(frames[j])}`,
        });
      }
    }
  }

  return findings;
}

/** Group findings for a readable failure message. */
export function summarize(findings: StressFinding[]): string {
  if (findings.length === 0) return "no findings";
  const byKind = new Map<string, StressFinding[]>();
  for (const f of findings) {
    byKind.set(f.kind, [...(byKind.get(f.kind) ?? []), f]);
  }
  return [...byKind]
    .map(([kind, list]) => {
      const rows = list
        .slice(0, 5)
        .map((f) => `    ${f.where} — ${f.detail}`)
        .join("\n");
      return `${kind} (${list.length}):\n${rows}`;
    })
    .join("\n  ");
}

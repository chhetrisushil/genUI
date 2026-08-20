import { DARK_THEME, LIGHT_THEME, dashboardSvg } from "@genui/shared";
import type { SheetWidget } from "@genui/shared";
import { Resvg } from "@resvg/resvg-js";
import type { DashboardPayload } from "../mcp/payload";
import { t } from "./i18n";

// ── The dashboard as a picture ───────────────────────────────────────────────
//
// SVG is built in @genui/shared (pure, isomorphic, testable by reading it) and
// rasterised here, because Slack renders PNG and not SVG. resvg is the whole
// dependency: a headless browser to screenshot a page would cost hundreds of
// megabytes and a second per render, for markup we can emit directly.
//
// Fonts are the one environment-dependent part. resvg needs real font files to
// draw text; a slim container with none produces a chart with invisible labels
// — worse than no chart, because it looks like data loss. So a render with no
// usable font is treated as a FAILURE, and the caller falls back to the text
// rendering that always works.

/** 2× so the image stays sharp on a retina display without doubling the layout. */
const SCALE = 2;
/** Slack's practical inline limit; beyond it the client scales down anyway. */
const MAX_WIDTH = 1400;

export interface RenderedImage {
  png: Buffer;
  width: number;
  height: number;
}

export class ImageRenderError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ImageRenderError";
  }
}

/** The payload's widgets in the shape the sheet renderer wants. */
export function sheetWidgets(payload: DashboardPayload): SheetWidget[] {
  return payload.widgets.map((w) => ({
    ...(w.title !== undefined && { title: w.title }),
    span: w.span,
    ...(w.data !== undefined && { data: w.data }),
    ...(w.text !== undefined && { text: w.text }),
    ...(w.unavailable !== undefined && { unavailable: w.unavailable }),
  }));
}

export interface DashboardImageOptions {
  subtitle?: string;
  width?: number;
  theme?: "light" | "dark";
}

/** Render a dashboard payload to a PNG. Throws {@link ImageRenderError}. */
export function renderDashboardImage(
  payload: DashboardPayload,
  options: DashboardImageOptions = {}
): RenderedImage {
  const widgets = sheetWidgets(payload);
  if (widgets.length === 0) throw new ImageRenderError("dashboard has no widgets to draw");

  const { svg, width, height } = dashboardSvg({
    title: payload.title,
    ...(options.subtitle !== undefined && { subtitle: options.subtitle }),
    widgets,
    width: Math.min(MAX_WIDTH, options.width ?? 1200),
    theme: options.theme === "dark" ? DARK_THEME : LIGHT_THEME,
    // The chart's own words (axis months, "no data") in the bot's language, so an
    // image posted to Slack does not read half-translated next to its caption.
    translate: t,
  });

  try {
    const resvg = new Resvg(svg, {
      fitTo: { mode: "width", value: Math.round(width * SCALE) },
      // System fonts, with an explicit default so a missing family falls back to
      // something real rather than to nothing.
      font: { loadSystemFonts: true, defaultFontFamily: "Helvetica" },
      background: "transparent",
    });
    const png = Buffer.from(resvg.render().asPng());
    return { png, width, height };
  } catch (err) {
    throw new ImageRenderError(`could not rasterise the dashboard: ${String(err)}`, { cause: err });
  }
}

/**
 * Can this process draw text at all?
 *
 * Rendering a glyph and checking the result is not blank is the only honest
 * test: resvg reports no error when it silently drops text it has no font for,
 * and a chart with invisible axis labels is worse than no chart. Called once at
 * boot so the failure is a log line, not a mystery image in someone's channel.
 */
export function canRenderText(): boolean {
  try {
    const probe = `<svg xmlns="http://www.w3.org/2000/svg" width="60" height="30"><rect width="60" height="30" fill="#fff"/><text x="2" y="22" font-size="20" fill="#000">Ag8</text></svg>`;
    const pixels = new Resvg(probe, {
      font: { loadSystemFonts: true, defaultFontFamily: "Helvetica" },
    })
      .render()
      .asPng();
    // A blank 60×30 white PNG compresses far smaller than one with glyphs in it.
    return pixels.length > 400;
  } catch {
    return false;
  }
}

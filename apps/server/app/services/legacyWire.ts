import type { PublicLayoutSchema } from "@genui/shared";
import { injectUserRender } from "../compose/publicLayout";
import { localizeLayout } from "./translate";

// ── The legacy `layout` response field (slice 6.2 R1 → deleted in 6.3) ───────
// The studio's clients (web `studio-page`, `DashboardStore`, the TUI `StudioScreen`) still read
// a legacy `layout` beside the wire; 6.3 moves them onto the wire and deletes this module. It is
// the ONE place a dashboard-detail response reads the stored layout column. Every viewer-facing
// response (public page, share, experiment, embed, MCP App, A2UI, codegen) carries the compiled
// wire alone — `test/legacyReaders.test.ts` pins that no other server module reads the columns.

/** The head's legacy layout for the studio's detail response: user render injected, localized. */
export function compatLayout(
  layout: PublicLayoutSchema,
  ownerId: string,
  locale: string
): PublicLayoutSchema {
  return localizeLayout(injectUserRender(layout, ownerId), locale);
}

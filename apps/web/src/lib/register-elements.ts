// The `lu-*` elements genUI's dashboards actually draw (see TAG_FOR_KIND in studio/kind-tags.ts),
// registered one by one instead of via `@loomwork/ui-renderer-lit/register`, which defines EVERY element
// (chat, media, inputs, data-table, ...) that no genUI blueprint kind uses. This is what keeps the
// distributable `genui-page.js` embed small; a new kind in TAG_FOR_KIND needs its element added here.
import "@loomwork/ui-renderer-lit/elements/lu-bar-chart";
import "@loomwork/ui-renderer-lit/elements/lu-embedded"; // <lu-a2ui-widget>, <lu-sandbox-widget>
import "@loomwork/ui-renderer-lit/elements/lu-kpi";
import "@loomwork/ui-renderer-lit/elements/lu-note";
import "@loomwork/ui-renderer-lit/elements/lu-status-card";
import "@loomwork/ui-renderer-lit/elements/lu-table";
import "@loomwork/ui-renderer-lit/elements/lu-time-range-picker";
import "@loomwork/ui-renderer-lit/elements/lu-timeseries";

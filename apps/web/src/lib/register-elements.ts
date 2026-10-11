// The `lu-*` elements genUI's dashboards actually draw (see TAG_FOR_KIND in studio/genui-registry.ts),
// registered one by one instead of via `@loom-ui/renderer-lit/register`, which defines EVERY element
// (chat, media, inputs, data-table, ...) that no genUI blueprint kind uses. This is what keeps the
// distributable `genui-page.js` embed small; a new kind in TAG_FOR_KIND needs its element added here.
import "@loom-ui/renderer-lit/elements/lu-bar-chart";
import "@loom-ui/renderer-lit/elements/lu-embedded"; // <lu-a2ui-widget>, <lu-sandbox-widget>
import "@loom-ui/renderer-lit/elements/lu-kpi";
import "@loom-ui/renderer-lit/elements/lu-note";
import "@loom-ui/renderer-lit/elements/lu-status-card";
import "@loom-ui/renderer-lit/elements/lu-table";
import "@loom-ui/renderer-lit/elements/lu-time-range-picker";
import "@loom-ui/renderer-lit/elements/lu-timeseries";

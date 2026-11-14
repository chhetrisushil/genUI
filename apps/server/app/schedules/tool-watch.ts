import { schedule$ } from "@loomwork/core";

// Poll the MCP server every minute (cron's floor); flap guards in the scan
// require 2 consecutive sightings/misses, so announcements land within ~2 min.
export const ToolWatchSchedule = schedule$({
  id: "tool-watch",
  cron: "* * * * *",
  flowId: "tool-watch",
  input: {},
});

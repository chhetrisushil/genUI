import { dropE2eDatabases } from "./lib/scratchDbs";

// Drop the run's scratch databases. Playwright runs global teardown BEFORE it stops the webServer
// (the server starts before global setup and stops after global teardown), so the drop happens while
// the server is still connected: DROP DATABASE ... WITH (FORCE) terminates its connections, and the
// server logging a terminated-connection error during shutdown is expected, not a failure. Teardown
// also runs after a failed or interrupted run; a hard-killed run is swept by the next run's creation.
export default function globalTeardown(): void {
  dropE2eDatabases();
}

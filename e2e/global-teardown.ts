import { dropE2eDatabases } from "./lib/scratchDbs";

// Drop the run's scratch databases. Playwright runs this after the webServer has stopped (and also
// after a failed or interrupted run); a hard-killed run is swept by the next run's creation.
export default function globalTeardown(): void {
  dropE2eDatabases();
}

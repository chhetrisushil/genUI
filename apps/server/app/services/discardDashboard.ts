/**
 * Remove the empty dashboard row a failed generate left behind. The caller is already failing
 * with the REAL error (the 422 the legacy projection raised, a 409 head race): that error is what
 * the user must see, so a cleanup that fails too is logged and swallowed here, never thrown.
 * `remove` is `store.deleteDashboard`; it is a parameter so this is testable without a database.
 */
export async function discardEmptyDashboard(
  dashboardId: string,
  remove: (id: string) => Promise<void>
): Promise<void> {
  try {
    await remove(dashboardId);
  } catch (cleanupErr) {
    console.error(
      `[dashboards] ${dashboardId}: could not remove the empty dashboard row after a failed generate write:`,
      cleanupErr
    );
  }
}

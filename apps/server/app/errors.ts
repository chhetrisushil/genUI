// Errors that are safe to surface to the client verbatim (with their HTTP
// status). Everything else is logged server-side and returned as a generic 500.
// Kept in its own module so the store layer can throw it without importing the
// services layer (which would create an import cycle).
export class UserFacingError extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message);
    this.name = "UserFacingError";
  }
}

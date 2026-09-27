import { describe, expect, it, vi } from "vitest";
import { UserFacingError } from "../errors";
import { forkOrGone } from "./forkGuard";

// A fork that races its source's deletion must answer 404 "dashboard not found" — never a 500 —
// and must not leave its half-made copy behind.
describe("forkOrGone", () => {
  const fkViolation = () =>
    Object.assign(
      new Error('insert violates foreign key constraint "experience_refs_blob_address_fkey"'),
      {
        code: "23503",
      }
    );

  it("maps a foreign-key violation (the source's blobs were just deleted) to 404 and rolls back", async () => {
    const rollback = vi.fn(async () => {});
    const fork = forkOrGone(async () => {
      throw fkViolation();
    }, rollback);
    await expect(fork).rejects.toBeInstanceOf(UserFacingError);
    await expect(fork).rejects.toMatchObject({ status: 404, message: "dashboard not found" });
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  it("maps a vanished source (its version or its bytes are gone) to 404", async () => {
    for (const gone of [
      new UserFacingError("dashboard version not found", 404),
      new UserFacingError("dashboard artifact sha256:x refused (artifact-missing): no bytes", 500),
    ]) {
      const rollback = vi.fn(async () => {});
      await expect(
        forkOrGone(async () => {
          throw gone;
        }, rollback)
      ).rejects.toMatchObject({ status: 404, message: "dashboard not found" });
      expect(rollback).toHaveBeenCalledTimes(1);
    }
  });

  it("any other failure still rolls the copy back and surfaces unchanged", async () => {
    const rollback = vi.fn(async () => {});
    const boom = new Error("disk on fire");
    await expect(
      forkOrGone(async () => {
        throw boom;
      }, rollback)
    ).rejects.toBe(boom);
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  it("a successful fork returns its result and rolls nothing back", async () => {
    const rollback = vi.fn(async () => {});
    expect(await forkOrGone(async () => "dash_new", rollback)).toBe("dash_new");
    expect(rollback).not.toHaveBeenCalled();
  });
});

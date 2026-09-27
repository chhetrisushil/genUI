import { describe, expect, it, vi } from "vitest";
import { UserFacingError } from "../errors";
import { VersionRefused } from "../store/experiences";
import { forkOrGone } from "./forkGuard";

vi.mock("../store/db", () => ({ appDb: {} }));

// A fork that races its source's deletion answers 404 "dashboard not found" — never a 500 — and
// leaves no half-made copy; the same failure with the source still there is a real fault.
describe("forkOrGone", () => {
  const fkViolation = () =>
    Object.assign(
      new Error('violates foreign key constraint "experience_refs_blob_address_fkey"'),
      {
        code: "23503",
      }
    );
  const gone = async () => false;
  const stillThere = async () => true;

  it("maps a foreign-key violation to 404 when the source is confirmed deleted, and rolls back", async () => {
    const rollback = vi.fn(async () => {});
    const fork = forkOrGone(
      async () => {
        throw fkViolation();
      },
      rollback,
      gone
    );
    await expect(fork).rejects.toMatchObject({ status: 404, message: "dashboard not found" });
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  it("re-throws the SAME failure when the source still exists (a real fault, not a race)", async () => {
    const rollback = vi.fn(async () => {});
    const err = fkViolation();
    await expect(
      forkOrGone(
        async () => {
          throw err;
        },
        rollback,
        stillThere
      )
    ).rejects.toBe(err);
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  it("maps a vanished version or its missing bytes (typed) to 404 when the source is gone", async () => {
    for (const vanished of [
      new UserFacingError("dashboard version not found", 404),
      new VersionRefused("sha256:x", "artifact-missing", "no bytes"),
    ]) {
      await expect(
        forkOrGone(
          async () => {
            throw vanished;
          },
          vi.fn(async () => {}),
          gone
        )
      ).rejects.toMatchObject({ status: 404, message: "dashboard not found" });
    }
    // A tampered artifact is a fault whatever the source's state.
    const tampered = new VersionRefused("sha256:x", "artifact-tampered", "mismatch");
    await expect(
      forkOrGone(
        async () => {
          throw tampered;
        },
        vi.fn(async () => {}),
        gone
      )
    ).rejects.toBe(tampered);
  });

  it("any other failure still rolls the copy back and surfaces unchanged", async () => {
    const rollback = vi.fn(async () => {});
    const boom = new Error("disk on fire");
    await expect(
      forkOrGone(
        async () => {
          throw boom;
        },
        rollback,
        gone
      )
    ).rejects.toBe(boom);
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  it("a successful fork returns its result and rolls nothing back", async () => {
    const rollback = vi.fn(async () => {});
    expect(await forkOrGone(async () => "dash_new", rollback, gone)).toBe("dash_new");
    expect(rollback).not.toHaveBeenCalled();
  });
});

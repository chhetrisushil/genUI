import { type FormField, validateForm } from "@genui/shared";
import { describe, expect, it } from "vitest";

// The shared form validator (used identically by the web client and the server
// as the authoritative gate). Covers required, the new field kinds, and each
// per-field constraint.

const field = (f: Partial<FormField> & Pick<FormField, "name" | "kind">): FormField => ({
  label: f.name,
  ...f,
});

describe("validateForm", () => {
  it("passes a fully valid submission", () => {
    const fields = [
      field({ name: "a", kind: "text", required: true }),
      field({ name: "b", kind: "multiselect", options: ["x", "y"], required: true }),
    ];
    expect(validateForm(fields, { a: "hi", b: ["x"] })).toEqual([]);
  });

  it("flags required fields left empty (string or empty array)", () => {
    const fields = [
      field({ name: "a", kind: "text", label: "A", required: true }),
      field({ name: "b", kind: "multiselect", label: "B", required: true }),
    ];
    const errs = validateForm(fields, { a: "", b: [] });
    expect(errs.map((e) => e.field)).toEqual(["a", "b"]);
    expect(errs[0].message).toContain("required");
  });

  it("skips constraint checks on an empty OPTIONAL field", () => {
    const fields = [field({ name: "a", kind: "number", min: 5 })];
    expect(validateForm(fields, { a: "" })).toEqual([]);
  });

  it("enforces numeric min/max and rejects non-numbers", () => {
    const fields = [field({ name: "n", kind: "number", label: "N", min: 1, max: 10 })];
    expect(validateForm(fields, { n: "5" })).toEqual([]);
    expect(validateForm(fields, { n: 0 })[0].message).toContain("1 or more");
    expect(validateForm(fields, { n: 11 })[0].message).toContain("10 or less");
    expect(validateForm(fields, { n: "abc" })[0].message).toContain("must be a number");
  });

  it("enforces date min/max lexicographically (ISO dates)", () => {
    const fields = [
      field({ name: "d", kind: "date", label: "D", min: "2026-01-01", max: "2026-12-31" }),
    ];
    expect(validateForm(fields, { d: "2026-06-15" })).toEqual([]);
    expect(validateForm(fields, { d: "2025-12-31" })[0].message).toContain("on or after");
    expect(validateForm(fields, { d: "2027-01-01" })[0].message).toContain("on or before");
  });

  it("enforces text length and pattern, tolerating a bad pattern", () => {
    expect(
      validateForm([field({ name: "t", kind: "text", label: "T", minLength: 3 })], { t: "ab" })[0]
        .message
    ).toContain("at least 3");
    expect(
      validateForm([field({ name: "t", kind: "text", label: "T", maxLength: 3 })], { t: "abcd" })[0]
        .message
    ).toContain("at most 3");
    expect(
      validateForm([field({ name: "t", kind: "text", label: "T", pattern: "^[0-9]+$" })], {
        t: "12a",
      })[0].message
    ).toContain("expected format");
    // An invalid author-supplied regex must never throw or block.
    expect(
      validateForm([field({ name: "t", kind: "text", pattern: "(" })], { t: "anything" })
    ).toEqual([]);
  });

  it("rejects a choice outside a select/multiselect's options", () => {
    const fields = [field({ name: "s", kind: "multiselect", label: "S", options: ["x", "y"] })];
    expect(validateForm(fields, { s: ["x", "z"] })[0].message).toContain(
      '"z" is not a valid option'
    );
    expect(validateForm(fields, { s: ["x", "y"] })).toEqual([]);
  });
});

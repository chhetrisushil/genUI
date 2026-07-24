import { describe, expect, it } from "vitest";
import { formatTokens } from "./api.js";

describe("formatTokens", () => {
  it("shows exact counts below 1000", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(1)).toBe("1");
    expect(formatTokens(999)).toBe("999");
  });

  it("uses one decimal k between 1k and 10k", () => {
    expect(formatTokens(1000)).toBe("1.0k");
    expect(formatTokens(1234)).toBe("1.2k");
    expect(formatTokens(9950)).toBe("9.9k"); // 9.95 → toFixed(1) rounds to 9.9/10.0
  });

  it("rounds to whole k at/above 10k", () => {
    expect(formatTokens(10000)).toBe("10k");
    expect(formatTokens(45678)).toBe("46k");
    expect(formatTokens(1_250_000)).toBe("1250k");
  });
});

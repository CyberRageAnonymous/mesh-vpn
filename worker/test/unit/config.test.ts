import { describe, expect, it } from "vitest";
import { normalizeWsPath, safeEqual } from "../../src/config";

describe("normalizeWsPath", () => {
  it("defaults to /mesh", () => {
    expect(normalizeWsPath(undefined)).toBe("/mesh");
    expect(normalizeWsPath("")).toBe("/mesh");
    expect(normalizeWsPath("  ")).toBe("/mesh");
  });

  it("adds leading slash", () => {
    expect(normalizeWsPath("mesh")).toBe("/mesh");
  });

  it("keeps existing slash", () => {
    expect(normalizeWsPath("/custom")).toBe("/custom");
  });
});

describe("safeEqual", () => {
  it("returns true for equal strings", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
  });

  it("returns false for different strings", () => {
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "ab")).toBe(false);
    expect(safeEqual("", "a")).toBe(false);
  });
});

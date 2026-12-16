import { describe, expect, it } from "vitest";
import { isDeliberateSlide } from "./slide";

describe("isDeliberateSlide", () => {
  it("accepts a full slide that has slowed down at the end", () => {
    expect(isDeliberateSlide(1, 0.2)).toBe(true);
    expect(isDeliberateSlide(0.92, 0)).toBe(true);
  });
  it("refuses a fling, even one that reaches the end", () => {
    expect(isDeliberateSlide(1, 2.5)).toBe(false);
  });
  it("refuses a slide that stops short", () => {
    expect(isDeliberateSlide(0.6, 0)).toBe(false);
  });
});

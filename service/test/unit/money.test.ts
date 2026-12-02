import { expect, it } from "vitest";
import { toMinorUnits } from "../../src/money.ts";

it("converts a JSON decimal without floating-point multiplication drift", () => {
  expect(toMinorUnits(JSON.parse("19.99"), "EUR")).toBe(1999);
});

it("pads a one-decimal string to two minor-unit digits", () => {
  expect(toMinorUnits("0.1", "EUR")).toBe(10);
});

it("refuses fractional minor units instead of rounding the charge", () => {
  expect(() => toMinorUnits(10.005, "EUR")).toThrow(RangeError);
});

it("refuses JPY so its whole-unit amount cannot be multiplied by 100", () => {
  expect(() => toMinorUnits(100, "JPY")).toThrow(RangeError);
});

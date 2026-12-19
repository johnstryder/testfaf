import { expect, test } from "bun:test";
import { mul } from "./math.ts";

test("mul", () => {
  expect(mul(4, 5)).toBe(20);
});

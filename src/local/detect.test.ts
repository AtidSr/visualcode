import { describe, expect, it } from "vitest";
import { examples } from "../examples";
import { detectLanguage } from "./detect";

describe("detectLanguage", () => {
  it("recognizes the bundled examples", () => {
    expect(examples.map((e) => detectLanguage(e.code))).toEqual(["Python", "JavaScript", "other"]);
  });

  it.each([
    ['print("hi")', "Python"],
    ["for x in range(3):\n    total = total + x", "Python"],
    ['console.log("hi")', "JavaScript"],
    ["const add = (a, b) => a + b;", "JavaScript"],
    ['#include <stdio.h>\nint main() { printf("hi"); }', "other"],
    ["function add(a: number, b: number) { return a + b; }", "other"],
    ["x = 5", null],
    ["", null],
  ] as const)("%j is %s", (code, language) => {
    expect(detectLanguage(code)).toBe(language);
  });
});

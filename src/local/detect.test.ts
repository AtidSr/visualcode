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
    ["function add(a: number, b: number) { return a + b; }", "TypeScript"],
    ["interface Node { val: number; next: Node | null; }\nconst head: Node = { val: 1, next: null };", "TypeScript"],
    ["type Pair<T> = [T, T];\nconst swap = <T>(p: Pair<T>): Pair<T> => [p[1], p[0]];", "TypeScript"],
    ["enum Dir { Up, Down }\nlet d: Dir = Dir.Up;", "TypeScript"],
    ["def greet(name: str) -> str:\n    return f'hi {name}'", "Python"],
    ["x = 5", null],
    ["", null],
  ] as const)("%j is %s", (code, language) => {
    expect(detectLanguage(code)).toBe(language);
  });
});

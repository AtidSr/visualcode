import { describe, expect, it } from "vitest";
import { buildLesson } from "../build-lesson";
import { instrument } from "../javascript/instrument";
import { jsPseudocode } from "../javascript/pseudocode";
import { runInstrumented } from "../javascript/runtime";
import { LIMITS } from "../trace";
import { transpileTypeScript } from "./transpile";

function lessonFor(code: string) {
  const js = transpileTypeScript(code);
  return buildLesson("TypeScript", jsPseudocode(js), runInstrumented(instrument(js), LIMITS));
}

const outputsOf = (lesson: ReturnType<typeof lessonFor>) =>
  lesson.steps.map((s) => s.output).filter((o): o is string => o !== null);

describe("running TypeScript locally", () => {
  it("runs typed functions, interfaces, generics, and type assertions", () => {
    const code = [
      "interface Node {",
      "  val: number;",
      "  next: Node | null;",
      "}",
      "type MaybeNode = Node | null;",
      "function firstVal<T extends { val: number }>(item: T): number {",
      "  return (item as { val: number }).val;",
      "}",
      "const head: Node = { val: 10, next: null };",
      "const second: MaybeNode = { val: 20, next: head };",
      "console.log(firstVal(second));",
    ].join("\n");

    const lesson = lessonFor(code);
    expect(lesson.language).toBe("TypeScript");
    expect(outputsOf(lesson)).toEqual(["20"]);
    expect(lesson.pseudocode.map((l) => l.text).join("\n")).toContain("FUNCTION firstVal(item)");
    expect(lesson.pseudocode.map((l) => l.text).join("\n")).toContain("head");
    const callStep = lesson.steps.find((s) => s.state?.frames.some((f) => f.name === "firstVal"));
    expect(callStep).toBeDefined();
    expect(lesson.steps.at(-1)?.counters?.calls).toBe(1);
    const objects = Object.values(lesson.steps.at(-1)?.state?.heap ?? {}).filter((o) => o.type === "object");
    expect(objects.length).toBeGreaterThanOrEqual(2);
  });

  it("supports enums and class parameter properties", () => {
    const code = [
      "enum Dir { Up = 1, Down }",
      "class Box {",
      "  constructor(public x: number, public dir: Dir) {}",
      "}",
      "const box = new Box(5, Dir.Down);",
      "console.log(box.x, box.dir);",
    ].join("\n");

    const lesson = lessonFor(code);
    expect(outputsOf(lesson)).toEqual(["5 2"]);
    const heapValues = Object.values(lesson.steps.at(-1)?.state?.heap ?? {});
    expect(heapValues.some((o) => o.type === "instance" && o.className === "Box")).toBe(true);
  });

  it("reports TypeScript syntax and runtime errors clearly", () => {
    expect(() => transpileTypeScript("function broken(: number) {}")).toThrow();
    let caught: unknown;
    try {
      transpileTypeScript("const x = 1;\nfunction broken(: number) {}");
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ loc: { line: 2 } });

    const code = [
      "function readName(user: { name: string } | undefined) {",
      "  return user!.name;",
      "}",
      "readName(undefined);",
    ].join("\n");
    const lesson = lessonFor(code);
    expect(lesson.steps.at(-1)?.explain).toContain("TypeScript stopped with an error on this line.");
  });

  it("yields zero steps when code contains only types", () => {
    const lesson = lessonFor("interface Empty { a: number; }\ntype Alias = string;");
    expect(lesson.steps).toEqual([]);
  });
});

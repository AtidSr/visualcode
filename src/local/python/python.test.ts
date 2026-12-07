import { loadPyodide, type PyodideAPI } from "pyodide";
import { beforeAll, describe, expect, it } from "vitest";
import { buildLesson } from "../build-lesson";
import { LIMITS, PythonResultSchema } from "../trace";
import { installTracer, PYODIDE_VERSION } from "./python";

// Runs tracer.py in the same Pyodide release the browser downloads, from the npm package.

let pyodide: PyodideAPI;
let run: ReturnType<typeof installTracer>;

beforeAll(async () => {
  pyodide = await loadPyodide();
  run = installTracer(pyodide);
}, 60_000);

function result(code: string) {
  return PythonResultSchema.parse(JSON.parse(run(code, LIMITS)));
}

function lessonFor(code: string) {
  const r = result(code);
  if (!r.ok) throw new Error(r.message);
  return buildLesson("Python", r.pseudo, r.trace);
}

const varsOf = (step: { vars: { name: string; value: string }[] }) => Object.fromEntries(step.vars.map((v) => [v.name, v.value]));

describe("Python", () => {
  it("runs the Pyodide release the browser loads", () => {
    expect(pyodide.version).toBe(PYODIDE_VERSION);
  });

  it("reads Python as pseudocode", () => {
    const r = result(`def classify(nums):
    total = 0
    for i in range(len(nums) - 1):
        if nums[i] % 2 == 0 and nums[i] != 0:
            total += nums[i]
        elif nums[i] > 5:
            print("big", nums[i])
        else:
            pass
    while total > 10:
        total //= 2
    a, b = b, a
    return total

for k in range(10, 0, -1):
    break
print(classify([4, 7, 1]))
`);
    expect(r.ok && r.pseudo.lines.map((l) => `${"  ".repeat(l.indent)}${l.text}`)).toEqual([
      "FUNCTION classify(nums)",
      "  SET total TO 0",
      "  FOR i FROM 0 TO length of nums - 2",
      "    IF nums[i] mod 2 = 0 AND nums[i] ≠ 0 THEN",
      "      SET total TO total + nums[i]",
      "    ELSE IF nums[i] > 5 THEN",
      "      PRINT 'big', nums[i]",
      "    ELSE",
      "      DO NOTHING",
      "  WHILE total > 10",
      "    SET total TO total // 2",
      "  SWAP a AND b",
      "  RETURN total",
      "FOR k FROM 10 DOWN TO 1",
      "  BREAK",
      "PRINT classify([4, 7, 1])",
    ]);
  });

  it("traces a loop, a branch and a recursive function with the right values", () => {
    const lesson = lessonFor(`def count_vowels(word):
    count = 0
    for ch in word:
        if ch in "aeiou":
            count += 1
            print("vowel", ch)
    return count

def factorial(n):
    if n <= 1:
        return 1
    return n * factorial(n - 1)

print(count_vowels("hello"))
print(factorial(4))
`);
    // "hello" has the vowels e and o; 4! = 24.
    expect(lesson.steps.map((s) => s.output).filter((o) => o !== null)).toEqual(["vowel e", "vowel o", "2", "24"]);
    const vowelE = lesson.steps.find((s) => s.output === "vowel e")!;
    expect(vowelE.line).toBe(6);
    expect(varsOf(vowelE)).toMatchObject({ word: "'hello'", count: "1", ch: "'e'" });
    const explains = lesson.steps.map((s) => s.explain);
    expect(explains).toContain("Is ch in 'aeiou'? No, so we skip it.");
    expect(explains).toContain("Return 2 to the caller.");
    expect(explains).toContain("factorial(3) gives back 6. Return 24 to the caller.");
    const baseCase = lesson.steps.find((s) => s.line === 10)!;
    expect(varsOf(baseCase)).toEqual({ n: "1", "call stack": "factorial(4) → factorial(3) → factorial(2) → factorial(1)" });
    expect(lesson.input).toBe("count_vowels('hello'), factorial(4)");
  });

  it("records stable heap object IDs, aliasing, circular refs, and counters", () => {
    const lesson = lessonFor(`def bubble_sort(items):
    n = len(items)
    for i in range(n - 1):
        for j in range(n - 1 - i):
            if items[j] > items[j + 1]:
                items[j], items[j + 1] = items[j + 1], items[j]
    return items

data = [5, 2, 4, 1]
alias = data
print(bubble_sort(data))
`);
    const last = lesson.steps.at(-1)!;
    expect(last.counters).toEqual({
      steps: lesson.steps.length,
      comparisons: 6,
      swaps: 5,
      calls: 1,
    });
    const modBindings = Object.fromEntries(last.state!.frames[0]!.locals.map((b) => [b.name, b.value]));
    expect(modBindings.data).toEqual(modBindings.alias);
    expect(modBindings.data).toMatchObject({ kind: "ref" });

    // Circular list test
    const circ = lessonFor(`a = [1]
a.append(a)
`);
    const cState = circ.steps.at(-1)!.state!;
    const aRef = cState.frames[0]!.locals.find((b) => b.name === "a")!.value;
    expect(aRef.kind).toBe("ref");
    if (aRef.kind === "ref") {
      const obj = cState.heap[aRef.id]!;
      expect(obj.type).toBe("list");
      if (obj.type === "list") expect(obj.items[1]).toEqual(aRef);
    }
  });

  it("ends with the error, explained, on the line that raised it", () => {
    const lesson = lessonFor(`scores = [3, 4]
print(scores[2])
`);
    const last = lesson.steps.at(-1)!;
    expect(last.line).toBe(2);
    expect(last.explain).toBe(
      "Python stopped with an error on this line. IndexError: list index out of range. The position is past the end. A list with n items has positions 0 to n - 1.",
    );
  });

  it("explains that input() can't be used", () => {
    const lesson = lessonFor(`name = input("Name? ")\nprint(name)\n`);
    expect(lesson.steps.at(-1)!.explain).toBe(
      "Python stopped on this line. input() can't wait for typing here. Put the value in the code instead, like name = 'Ada'.",
    );
  });

  it("stops a loop that never ends", () => {
    const lesson = lessonFor(`n = 0\nwhile True:\n    n += 1\n`);
    expect(lesson.steps).toHaveLength(200);
    expect(lesson.steps.at(-1)!.explain).toMatch(/stopped the program here/);
  });

  it("reports a syntax error instead of running", () => {
    expect(result("def broken(:\n    pass\n")).toEqual({ ok: false, message: "Line 1: invalid syntax" });
  });
});

import { describe, expect, it } from "vitest";
import { buildLesson } from "../build-lesson";
import { LIMITS } from "../trace";
import { instrument } from "./instrument";
import { jsPseudocode } from "./pseudocode";
import { formatValue, runInstrumented } from "./runtime";

/** Runs JavaScript the way the app does, minus the worker. */
function lessonFor(code: string) {
  return buildLesson("JavaScript", jsPseudocode(code), runInstrumented(instrument(code), LIMITS));
}

const pseudoText = (code: string) => jsPseudocode(code).lines.map((l) => `${"  ".repeat(l.indent)}${l.text}`);
const varsOf = (step: { vars: { name: string; value: string }[] }) => Object.fromEntries(step.vars.map((v) => [v.name, v.value]));

describe("jsPseudocode", () => {
  it("reads functions, loops, branches, prints and assignments as pseudocode", () => {
    const code = `function sumEvens(nums) {
  let total = 0;
  for (let i = 0; i < nums.length; i++) {
    if (nums[i] % 2 === 0 && nums[i] !== 0) {
      total += nums[i];
    } else if (nums[i] > 5) {
      console.log("big", nums[i]);
    } else {
      continue;
    }
  }
  return total;
}
const double = (x) => x * 2;
let n = 3;
while (n > 0) n--;
for (let k = 10; k > 0; k -= 2) {}
[a, b] = [b, a];
console.log(double(sumEvens([4, 7, 1])));
`;
    expect(pseudoText(code)).toEqual([
      "FUNCTION sumEvens(nums)",
      "  SET total TO 0",
      "  FOR i FROM 0 TO length of nums - 1",
      "    IF nums[i] mod 2 = 0 AND nums[i] ≠ 0 THEN",
      "      SET total TO total + nums[i]",
      "    ELSE IF nums[i] > 5 THEN",
      '      PRINT "big", nums[i]',
      "    ELSE",
      "      CONTINUE",
      "  RETURN total",
      "FUNCTION double(x)",
      "  RETURN x × 2",
      "SET n TO 3",
      "WHILE n > 0",
      "  SET n TO n - 1",
      "FOR k FROM 10 DOWN TO 1 STEP 2",
      "SWAP a AND b",
      "PRINT double(sumEvens([4, 7, 1]))",
    ]);
  });

  it("throws on code that isn't JavaScript", () => {
    expect(() => jsPseudocode("def f(x):\n    return x")).toThrow(SyntaxError);
  });
});

describe("running JavaScript locally", () => {
  it("traces a loop step by step with the right values", () => {
    const lesson = lessonFor(`let total = 0;
for (let i = 1; i <= 3; i++) {
  if (i % 2 === 0) {
    console.log("even", i);
  }
  total += i;
}
console.log(total);
`);
    // 1 SET total TO 0 · 2 FOR i FROM 1 TO 3 · 3 IF i mod 2 = 0 THEN · 4 PRINT "even", i · 5 SET total TO total + i · 6 PRINT total
    expect(lesson.steps.map((s) => s.line)).toEqual([1, 2, 3, 5, 2, 3, 4, 5, 2, 3, 5, 2, 6]);
    expect(lesson.steps.map((s) => s.output).filter((o) => o !== null)).toEqual(["even 2", "6"]);
    expect(varsOf(lesson.steps[3]!)).toEqual({ total: "1", i: "1" });
    expect(varsOf(lesson.steps[4]!)).toEqual({ total: "1", i: "2" });
    expect(lesson.steps[4]!.explain).toBe("Next round of the loop: i is now 2.");
    expect(lesson.steps[5]!.explain).toBe("Is i mod 2 = 0? Yes, so we go inside the IF.");
    expect(varsOf(lesson.steps[10]!)).toEqual({ total: "6", i: "3" });
    expect(lesson.steps[11]!.explain).toBe("The loop is done (i is now 4).");
    // i belongs to the loop, so it is gone after it.
    expect(varsOf(lesson.steps[12]!)).toEqual({ total: "6" });
  });

  it("follows arrow functions and recursion and prints what console.log prints", () => {
    const lesson = lessonFor(`const square = (x) => x * x;

function sumOfSquares(limit) {
  let total = 0;
  for (let i = 1; i <= limit; i++) {
    total += square(i);
  }
  return total;
}

function fib(n) {
  if (n < 2) return n;
  return fib(n - 1) + fib(n - 2);
}

console.log(sumOfSquares(3));
console.log(fib(3));
`);
    const explains = lesson.steps.map((s) => s.explain);
    // 1² + 2² + 3² = 14, and fib(3) = fib(2) + fib(1) = (1 + 0) + 1 = 2.
    expect(lesson.steps.map((s) => s.output).filter((o) => o !== null)).toEqual(["14", "2"]);
    expect(explains).toContain("square(2) gives back 4. Set total to 5.");
    expect(explains).toContain("fib(0) gives back 0. Return 1 to the caller.");
    expect(explains).toContain("fib(1) gives back 1. Return 2 to the caller.");
    const stacks = lesson.steps.flatMap((s) => s.vars.filter((v) => v.name === "call stack").map((v) => v.value));
    expect(stacks).toContain("fib(3) → fib(2) → fib(1)");
    expect(lesson.input).toBe("sumOfSquares(3), fib(3)");
  });

  it("hides let variables until their line runs, and loop variables outside their loop", () => {
    const lesson = lessonFor(`let a = 1;
for (const x of [5]) {
  const y = x * 2;
}
let b = 2;
`);
    expect(lesson.steps.map((s) => s.vars.map((v) => v.name))).toEqual([["a"], ["a", "x"], ["a", "x", "y"], ["a", "b"]]);
  });

  it("shows this inside methods", () => {
    const lesson = lessonFor(`class Counter {
  constructor(start) { this.count = start; }
  bump() { this.count += 1; return this.count; }
}
const c = new Counter(5);
c.bump();
`);
    expect(lesson.steps.map((s) => s.explain)).toContain("bump() gives back 6. Now c is Counter { count: 6 }.");
    expect(lesson.steps.some((s) => s.vars.some((v) => v.name === "this" && v.value === "Counter { count: 5 }"))).toBe(true);
  });

  it("ends with the error, explained, on the line that threw", () => {
    const lesson = lessonFor(`function firstName(people) {
  const first = people[0];
  return first.name;
}
console.log(firstName([]));
`);
    const last = lesson.steps.at(-1)!;
    expect(last.line).toBe(3);
    expect(last.explain).toBe(
      "JavaScript stopped with an error on this line. TypeError: Cannot read properties of undefined (reading 'name'). A value was used in a way its type doesn't allow.",
    );
    expect(varsOf(last)).toEqual({ people: "[]", first: "undefined" });
  });

  it("stops a loop that never ends", () => {
    const lesson = lessonFor(`let n = 0;
while (true) {
  n++;
}
`);
    expect(lesson.steps).toHaveLength(200);
    expect(lesson.steps.at(-1)!.explain).toMatch(/stopped the program here/);
    expect(lesson.summary).toMatch(/stopped the program because it kept going/);
  });

  it("records stable heap object IDs, circular references, frame IDs, and counters", () => {
    const lesson = lessonFor(`function fact(n) {
  if (n <= 1) return 1;
  return n * fact(n - 1);
}
const arr = [10, 20];
const alias = arr;
arr.push(arr);
console.log(fact(4));
`);
    const peak = lesson.steps.find((s) => s.state?.frames.length === 5)!;
    const frameIds = peak.state!.frames.map((f) => f.id);
    expect(new Set(frameIds).size).toBe(5);
    const modLocals = Object.fromEntries(peak.state!.frames[0]!.locals.map((b) => [b.name, b.value]));
    expect(modLocals.arr).toEqual(modLocals.alias);
    if (modLocals.arr?.kind === "ref") {
      const arrObj = peak.state!.heap[modLocals.arr.id]!;
      expect(arrObj.type).toBe("array");
      if (arrObj.type === "array") expect(arrObj.items[2]).toEqual(modLocals.arr);
    }
    const last = lesson.steps.at(-1)!;
    expect(last.counters).toEqual({ steps: lesson.steps.length, comparisons: 4, swaps: 0, calls: 4 });
  });
});

describe("formatValue", () => {
  it("writes values the way a beginner would", () => {
    expect(formatValue("hi")).toBe('"hi"');
    expect(formatValue([1, [2, "x"], null])).toBe('[1, [2, "x"], null]');
    expect(formatValue({ a: 1, "b c": true })).toBe('{ a: 1, "b c": true }');
    expect(formatValue(new Map([["k", 1]]))).toBe('Map(1) { "k" => 1 }');
    expect(formatValue(undefined)).toBe("undefined");
  });
});

import { describe, expect, it } from "vitest";
import { buildLesson, MAX_STEPS } from "./build-lesson";
import type { Pseudo, PseudoLine, RawTrace, TraceEvent, Vars } from "./trace";

// Hand-written pseudocode and traces, the way the Python tracer reports them: locs are source lines,
// and each event's vars are its frame's variables after that step.

function pseudo(lines: PseudoLine[], spans?: Pseudo["spans"]): Pseudo {
  return { lines, spans: spans ?? lines.map((l) => [l.id, l.id, l.id]) };
}

const line = (loc: number, vars: Vars, out = ""): TraceEvent => ({ kind: "line", loc, depth: 0, vars, out });
const trace = (events: TraceEvent[], extra: Partial<RawTrace> = {}): RawTrace => ({ events, error: null, truncated: false, ...extra });

const loop = pseudo([
  { id: 1, text: "SET total TO 0", indent: 0, kind: "set" },
  { id: 2, text: "FOR EACH x IN [1, 2]", indent: 0, kind: "loop" },
  { id: 3, text: "SET total TO total + x", indent: 1, kind: "set" },
  { id: 4, text: "PRINT total", indent: 0, kind: "print" },
]);

const loopRun = trace([
  line(1, [["total", "0"]]),
  line(2, [["total", "0"], ["x", "1"]]),
  line(3, [["total", "1"], ["x", "1"]]),
  line(2, [["total", "1"], ["x", "2"]]),
  line(3, [["total", "3"], ["x", "2"]]),
  line(2, [["total", "3"], ["x", "2"]]),
  line(4, [["total", "3"], ["x", "2"]], "3\n"),
]);

describe("buildLesson", () => {
  it("plays each step on its pseudocode line with the variables after it", () => {
    const lesson = buildLesson("Python", loop, loopRun);
    expect(lesson.steps.map((s) => s.line)).toEqual([1, 2, 3, 2, 3, 2, 4]);
    expect(lesson.steps[2]!.vars).toEqual([
      { name: "total", value: "1", changed: true },
      { name: "x", value: "1", changed: false },
    ]);
    expect(lesson.steps.map((s) => s.output)).toEqual([null, null, null, null, null, null, "3"]);
    expect(lesson.pseudocode).toEqual([
      { id: 1, text: "SET total TO 0", indent: 0 },
      { id: 2, text: "FOR EACH x IN [1, 2]", indent: 0 },
      { id: 3, text: "SET total TO total + x", indent: 1 },
      { id: 4, text: "PRINT total", indent: 0 },
    ]);
  });

  it("explains assignments, loop rounds and prints in plain words", () => {
    const explains = buildLesson("Python", loop, loopRun).steps.map((s) => s.explain);
    expect(explains).toEqual([
      "Set total to 0.",
      "Start the loop: x is 1.",
      "Set total to 1.",
      "Next round of the loop: x is now 2.",
      "Set total to 3.",
      "The loop is done.",
      'Print "3".',
    ]);
  });

  it("says no AI was used and how many steps ran", () => {
    const lesson = buildLesson("Python", loop, loopRun);
    expect(lesson.language).toBe("Python");
    expect(lesson.summary).toBe("Ran 7 steps in your browser. No AI used.");
    expect(lesson.title).toBe("Your Python program");
    expect(lesson.input).toBe("");
  });

  it("folds a statement spread over several lines into one step and skips lines with no pseudocode", () => {
    const multi = pseudo(
      [
        { id: 1, text: "SET total TO sum(nums)", indent: 0, kind: "set" },
        { id: 2, text: "PRINT total", indent: 0, kind: "print" },
      ],
      [
        [3, 5, 1],
        [6, 6, 2],
      ],
    );
    const lesson = buildLesson(
      "Python",
      multi,
      trace([line(1, []), line(3, []), line(4, []), line(3, [["total", "6"]]), line(6, [["total", "6"]], "6\n")]),
    );
    expect(lesson.steps.map((s) => [s.line, s.explain])).toEqual([
      [1, "Set total to 6."],
      [2, 'Print "6".'],
    ]);
  });

  it("tells whether an IF was taken from where the program went next", () => {
    const branch = pseudo([
      { id: 1, text: "IF n > 1 THEN", indent: 0, kind: "if", cond: "n > 1" },
      { id: 2, text: "PRINT 'big'", indent: 1, kind: "print" },
      { id: 3, text: "ELSE IF n = 1 THEN", indent: 0, kind: "if", cond: "n = 1" },
      { id: 4, text: "PRINT 'one'", indent: 1, kind: "print" },
      { id: 5, text: "PRINT 'done'", indent: 0, kind: "print" },
    ]);
    const lesson = buildLesson("Python", branch, trace([line(1, []), line(3, []), line(4, [], "one\n"), line(5, [], "done\n")]));
    expect(lesson.steps.map((s) => s.explain)).toEqual([
      "Is n > 1? No, so we skip it.",
      "Is n = 1? Yes, so we go inside the ELSE IF.",
      'Print "one".',
      'Print "done".',
    ]);
  });

  it("follows calls and returns through recursion, with a call stack", () => {
    const fact = pseudo([
      { id: 1, text: "FUNCTION fact(n)", indent: 0, kind: "function", name: "fact" },
      { id: 2, text: "IF n <= 1 THEN", indent: 1, kind: "if", cond: "n <= 1" },
      { id: 3, text: "RETURN 1", indent: 2, kind: "return" },
      { id: 4, text: "RETURN n × fact(n - 1)", indent: 1, kind: "return" },
      { id: 5, text: "PRINT fact(2)", indent: 0, kind: "print" },
    ]);
    const at = (kind: "line" | "call", loc: number, depth: number, n: string, name = "fact"): TraceEvent =>
      kind === "call" ? { kind, loc, depth, vars: [["n", n]], out: "", name } : { kind, loc, depth, vars: [["n", n]], out: "" };
    const resume = (loc: number, depth: number, vars: Vars, value: string, out = ""): TraceEvent => ({ kind: "resume", loc, depth, vars, out, value });
    const lesson = buildLesson(
      "Python",
      fact,
      trace([
        line(1, []),
        line(5, []),
        at("call", 1, 1, "2"),
        at("line", 2, 1, "2"),
        at("line", 4, 1, "2"),
        at("call", 1, 2, "1"),
        at("line", 2, 2, "1"),
        at("line", 3, 2, "1"),
        resume(4, 1, [["n", "2"]], "1"),
        resume(5, 0, [], "2", "2\n"),
      ]),
    );
    expect(lesson.steps.map((s) => [s.line, s.explain])).toEqual([
      [1, "Define fact. Its code runs only when something calls it."],
      [5, "To print, we first need fact(2)."],
      [1, "Enter fact with n = 2."],
      [2, "Is n <= 1? No, so we skip it."],
      [4, "To work out the value to return, we first need fact(1)."],
      [1, "A new call of fact starts with n = 1. The earlier call waits until this one is done."],
      [2, "Is n <= 1? Yes, so we go inside the IF."],
      [3, "Return 1 to the caller."],
      [4, "fact(1) gives back 1. Return 2 to the caller."],
      [5, 'fact(2) gives back 2. Print "2".'],
    ]);
    const stackAt = (i: number) => lesson.steps[i]!.vars.find((v) => v.name === "call stack")?.value;
    expect(stackAt(7)).toBe("fact(2) → fact(1)");
    expect(stackAt(8)).toBe("fact(2)");
    expect(stackAt(9)).toBeUndefined();
    // Back in the caller, n = 2 is the caller's own unchanged value, not a change from the callee's n = 1.
    expect(lesson.steps[8]!.vars.find((v) => v.name === "n")).toEqual({ name: "n", value: "2", changed: false });
    expect(lesson.title).toBe("fact");
    expect(lesson.input).toBe("fact(2)");
  });

  it("turns a runtime error into the last step, explained in plain words", () => {
    const lesson = buildLesson(
      "Python",
      pseudo([
        { id: 1, text: "SET x TO 10", indent: 0, kind: "set" },
        { id: 2, text: "SET y TO x / 0", indent: 0, kind: "set" },
      ]),
      trace([line(1, [["x", "10"]]), line(2, [["x", "10"]])], { error: { name: "ZeroDivisionError", message: "division by zero" } }),
    );
    expect(lesson.steps).toHaveLength(2);
    expect(lesson.steps[1]!.line).toBe(2);
    expect(lesson.steps[1]!.explain).toBe(
      "Python stopped with an error on this line. ZeroDivisionError: division by zero. You can't divide by zero.",
    );
    expect(lesson.summary).toBe("Ran 2 steps in your browser. It ended with an error (ZeroDivisionError). No AI used.");
  });

  it(`keeps at most ${MAX_STEPS} steps and says the program was stopped`, () => {
    const spin = pseudo([
      { id: 1, text: "WHILE True", indent: 0, kind: "loop", cond: "True" },
      { id: 2, text: "SET n TO n + 1", indent: 1, kind: "set" },
    ]);
    const events = Array.from({ length: 600 }, (_, i) => line(i % 2 ? 2 : 1, [["n", String(Math.floor(i / 2))]]));
    const lesson = buildLesson("Python", spin, trace(events, { truncated: true }));
    expect(lesson.steps).toHaveLength(MAX_STEPS);
    expect(lesson.steps.at(-1)!.explain).toMatch(/VisualCode stopped the program here because it was still running/);
    expect(lesson.summary).toMatch(/^Ran 200 steps in your browser, then stopped the program because it kept going\./);
  });

  it("points out a function that is defined but never called", () => {
    const lesson = buildLesson(
      "JavaScript",
      pseudo([
        { id: 1, text: "FUNCTION greet(name)", indent: 0, kind: "function", name: "greet" },
        { id: 2, text: "PRINT name", indent: 1, kind: "print" },
      ]),
      trace([line(1, [])]),
    );
    expect(lesson.summary).toBe(
      "Ran 1 step in your browser. The code defines greet but never calls it. Add a call at the bottom, like greet(…), to watch it run. No AI used.",
    );
  });

  it("detects a 3-line temp-variable array swap in step counters", () => {
    const prog = pseudo([
      { id: 1, text: "SET tmp TO arr[0]", indent: 0, kind: "set" },
      { id: 2, text: "SET arr[0] TO arr[1]", indent: 0, kind: "set" },
      { id: 3, text: "SET arr[1] TO tmp", indent: 0, kind: "set" },
    ]);
    const snap = (items: string[]): TraceEvent["state"] => ({
      frames: [{ id: "f0", name: "<module>", isGlobal: true, locals: [{ name: "arr", value: { kind: "ref", id: "1" } }] }],
      heap: { "1": { id: "1", type: "list", items: items.map((v) => ({ kind: "primitive", type: "int", value: v })) } },
    });
    const lesson = buildLesson(
      "Python",
      prog,
      trace([
        { kind: "line", loc: 1, depth: 0, vars: [["arr", "[5, 2]"]], out: "", state: snap(["5", "2"]) },
        { kind: "line", loc: 2, depth: 0, vars: [["arr", "[2, 2]"]], out: "", state: snap(["2", "2"]) },
        { kind: "line", loc: 3, depth: 0, vars: [["arr", "[2, 5]"]], out: "", state: snap(["2", "5"]) },
      ]),
    );
    expect(lesson.steps.map((s) => s.counters?.swaps)).toEqual([0, 0, 1]);
  });
});

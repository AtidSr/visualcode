import type { RuntimeSnapshot, RuntimeValue, StepCounters } from "../heap";
import type { Lesson, Step } from "../lesson";
import type { Pseudo, PseudoLine, RawTrace, TraceEvent, Vars } from "./trace";

export type LocalLanguage = "Python" | "JavaScript" | "TypeScript";

export const MAX_STEPS = 200;

/** A trace event placed on its pseudocode line. Repeats of one line merge into one moment. */
type Moment = { event: TraceEvent; line: PseudoLine; vars: Vars; out: string; state?: RuntimeSnapshot };

/** Everything a sentence template may need to describe one moment. */
type Context = {
  changes: Vars;
  output: string | null;
  /** Set when the very next moment enters a function: the call this line is waiting on. */
  callee: string | undefined;
  /** For IF and loop headers: whether execution went into the block. */
  inside: boolean | undefined;
  /** For loop headers: whether we came back from inside the loop body. */
  again: boolean;
  /** For RETURN lines: the value the function handed back. */
  returned: string | undefined;
  resumed: boolean;
};

const NOTHING = new Set(["None", "undefined"]);

export function buildLesson(language: LocalLanguage, pseudo: Pseudo, trace: RawTrace): Lesson {
  const moments = toMoments(pseudo, trace.events);
  const capped = moments.length > MAX_STEPS;
  const shown = moments.slice(0, MAX_STEPS);
  const error = capped ? null : trace.error;
  const recursive = isRecursive(moments);

  const steps: Step[] = [];
  const stack: string[] = []; // stack[d - 1] labels the call running at depth d
  const lastVars = new Map<number, Map<string, string>>();
  const counters: StepCounters = { steps: 0, comparisons: 0, swaps: 0, calls: 0 };
  let prevState: RuntimeSnapshot | undefined;
  const preOverwrite = new Map<string, RuntimeValue[]>();
  shown.forEach((moment, i) => {
    const { event } = moment;
    const finished = event.kind === "resume" ? stack[event.depth] : undefined;
    const wasOnStack = event.kind === "call" && stack.slice(0, event.depth - 1).some((label) => nameOf(label) === event.name);
    stack.length = Math.min(stack.length, event.kind === "call" ? event.depth - 1 : event.depth);
    if (event.kind === "call") {
      stack.push(callLabel(event.name, moment.vars));
      lastVars.set(event.depth, new Map());
    }

    const vars: Vars = recursive && event.depth > 0 ? [...moment.vars, ["call stack", stackText(stack)]] : moment.vars;
    const before = lastVars.get(event.depth) ?? new Map<string, string>();
    lastVars.set(event.depth, new Map(vars));
    const changes = vars.filter(([name, value]) => name !== "call stack" && before.get(name) !== value);
    const output = moment.out === "" ? null : moment.out.replace(/\n$/, "");
    const callee = calleeAfter(moments, i);

    counters.steps = i + 1;
    if (event.kind === "call") counters.calls += 1;
    if (moment.line.hasCompare && event.kind !== "call" && !callee) counters.comparisons += 1;
    if (moment.line.kind === "swap" || (moment.line.kind === "set" && detectArraySwap(prevState, moment.state, preOverwrite))) counters.swaps += 1;
    else updateOverwriteBaseline(prevState, moment.state, preOverwrite);
    if (moment.state) prevState = moment.state;

    let explain: string;
    if (event.kind === "call") {
      explain = describeCall(event.name, moment.vars, wasOnStack && event.name !== "");
    } else {
      const context: Context = {
        changes,
        output,
        callee,
        inside: wentInside(moments, i, pseudo.lines),
        again: cameFromInside(moments, i, pseudo.lines),
        returned: returnedValue(moments, i),
        resumed: event.kind === "resume",
      };
      const lead = event.kind === "resume" ? describeResume(finished, event.value) : "";
      explain = [lead, describeLine(moment.line, context), extras(moment.line, context)].filter(Boolean).join(" ");
    }

    steps.push({
      line: moment.line.id,
      explain,
      vars: vars.map(([name, value]) => ({ name, value, changed: before.get(name) !== value })),
      output,
      ...(moment.state ? { state: moment.state } : {}),
      counters: { ...counters },
      eventKind: event.kind,
    });
  });

  const last = steps.at(-1);
  if (last && error) last.explain = describeError(language, error);
  if (last && (trace.truncated || capped)) last.explain += ` ${STOPPED}`;

  const defined = pseudo.lines.flatMap((l) => ((l.kind === "function" || l.kind === "class") && l.indent === 0 ? [l.name] : []));
  return {
    language,
    title: defined.length ? defined.join(", ") : `Your ${language} program`,
    summary: summarize(steps.length, trace.truncated || capped, error, moments, pseudo),
    pseudocode: pseudo.lines.map(({ id, text, indent }) => ({ id, text, indent })),
    input: topLevelCalls(moments),
    steps,
  };
}

const STOPPED =
  "VisualCode stopped the program here because it was still running. That usually means a loop that never ends. If the loop does end, try a smaller input.";

function toMoments(pseudo: Pseudo, events: TraceEvent[]): Moment[] {
  const byId = new Map(pseudo.lines.map((l) => [l.id, l]));
  const moments: Moment[] = [];
  for (const event of events) {
    const line = byId.get(locate(pseudo.spans, event.loc) ?? 0);
    const last = moments.at(-1);
    if (!line) {
      if (last) last.out += event.out;
      continue;
    }
    const repeat =
      last && event.kind === "line" && last.event.kind === "line" && last.line.id === line.id && last.event.depth === event.depth;
    if (repeat) {
      last.out += event.out;
      last.vars = event.vars;
      if (event.state) last.state = event.state;
    } else {
      moments.push({ event, line, vars: event.vars, out: event.out, state: event.state });
    }
  }
  return moments;
}

function sameRuntimeValue(a: RuntimeValue, b: RuntimeValue): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind === "ref" && b.kind === "ref" ? a.id === b.id : a.kind === "primitive" && b.kind === "primitive" && a.type === b.type && a.value === b.value;
}

function isTransposition(a: RuntimeValue[], b: RuntimeValue[]): boolean {
  if (a.length !== b.length) return false;
  const diff: number[] = [];
  for (let k = 0; k < b.length; k++) {
    if (!sameRuntimeValue(a[k]!, b[k]!)) diff.push(k);
  }
  if (diff.length !== 2) return false;
  const [p, q] = diff as [number, number];
  return sameRuntimeValue(a[p]!, b[q]!) && sameRuntimeValue(a[q]!, b[p]!);
}

function updateOverwriteBaseline(
  prev: RuntimeSnapshot | undefined,
  next: RuntimeSnapshot | undefined,
  preOverwrite: Map<string, RuntimeValue[]>,
): void {
  if (!prev || !next) return;
  for (const [id, obj] of Object.entries(next.heap)) {
    if (obj.type !== "list" && obj.type !== "array") continue;
    const before = prev.heap[id];
    if (!before || before.type !== obj.type || before.items.length !== obj.items.length) {
      preOverwrite.delete(id);
      continue;
    }
    const diff: number[] = [];
    for (let k = 0; k < obj.items.length; k++) {
      if (!sameRuntimeValue(before.items[k]!, obj.items[k]!)) diff.push(k);
    }
    if (diff.length === 1) {
      const idx = diff[0]!;
      if (obj.items.some((v, k) => k !== idx && sameRuntimeValue(v, obj.items[idx]!))) {
        preOverwrite.set(id, before.items);
      } else {
        preOverwrite.delete(id);
      }
    } else if (diff.length > 0) {
      preOverwrite.delete(id);
    }
  }
}

function detectArraySwap(
  prev: RuntimeSnapshot | undefined,
  next: RuntimeSnapshot | undefined,
  preOverwrite: Map<string, RuntimeValue[]>,
): boolean {
  if (!prev || !next) return false;
  for (const [id, obj] of Object.entries(next.heap)) {
    if (obj.type !== "list" && obj.type !== "array") continue;
    const before = prev.heap[id];
    if (before && before.type === obj.type && isTransposition(before.items, obj.items)) {
      preOverwrite.delete(id);
      return true;
    }
    const saved = preOverwrite.get(id);
    if (saved && isTransposition(saved, obj.items)) {
      preOverwrite.delete(id);
      return true;
    }
  }
  updateOverwriteBaseline(prev, next, preOverwrite);
  return false;
}

/** The pseudocode line whose span holds loc. Nested spans beat their parents. */
function locate(spans: Pseudo["spans"], loc: number): number | undefined {
  let best: Pseudo["spans"][number] | undefined;
  for (const span of spans) {
    if (span[0] <= loc && loc <= span[1] && (!best || span[0] > best[0])) best = span;
  }
  return best?.[2];
}

function isRecursive(moments: Moment[]): boolean {
  const names: string[] = [];
  for (const { event } of moments) {
    names.length = Math.min(names.length, event.kind === "call" ? event.depth - 1 : event.depth);
    if (event.kind !== "call") continue;
    if (event.name && names.includes(event.name)) return true;
    names.push(event.name);
  }
  return false;
}

function callLabel(name: string, args: Vars): string {
  const shown = args.filter(([arg]) => arg !== "self" && arg !== "this").map(([, value]) => clip(value, 24));
  return `${name || "function"}(${shown.join(", ")})`;
}

function stackText(stack: string[]): string {
  const shown = stack.length > 5 ? [stack[0]!, "…", ...stack.slice(-3)] : stack;
  return shown.join(" → ");
}

function nameOf(label: string): string {
  return label.slice(0, label.indexOf("("));
}

function calleeAfter(moments: Moment[], i: number): string | undefined {
  const next = moments[i + 1];
  const here = moments[i]!.event.depth;
  return next?.event.kind === "call" && next.event.depth === here + 1 ? callLabel(next.event.name, next.vars) : undefined;
}

/** The next moment in the same call, skipping resumes that only finish evaluating this same line. */
function nextInFrame(moments: Moment[], i: number): Moment | undefined {
  const { event, line } = moments[i]!;
  for (let j = i + 1; j < moments.length; j++) {
    const m = moments[j]!;
    if (m.event.depth > event.depth) continue;
    if (m.event.depth < event.depth) return undefined;
    if (m.event.kind === "resume" && m.line.id === line.id) continue;
    return m;
  }
  return undefined;
}

function wentInside(moments: Moment[], i: number, lines: PseudoLine[]): boolean | undefined {
  const header = moments[i]!.line;
  if (header.kind !== "if" && header.kind !== "loop") return undefined;
  const next = nextInFrame(moments, i);
  if (!next) return undefined;
  if (header.kind === "loop" && header.bottom) return next.line.id < header.id;
  return next.line.id > header.id && next.line.id <= blockEnd(lines, header);
}

function cameFromInside(moments: Moment[], i: number, lines: PseudoLine[]): boolean {
  const { event, line } = moments[i]!;
  if (line.kind !== "loop") return false;
  for (let j = i - 1; j >= 0; j--) {
    const m = moments[j]!;
    if (m.event.depth > event.depth) continue;
    if (m.event.depth < event.depth) return false;
    if (m.line.id === line.id && m.event.kind === "resume") continue;
    return line.bottom ? m.line.id < line.id : m.line.id > line.id && m.line.id <= blockEnd(lines, line);
  }
  return false;
}

/** The id of the last pseudocode line nested under header. Lines are in id order, starting at 1. */
function blockEnd(lines: PseudoLine[], header: PseudoLine): number {
  let end = header.id;
  for (const line of lines.slice(header.id)) {
    if (line.indent <= header.indent) break;
    end = line.id;
  }
  return end;
}

function returnedValue(moments: Moment[], i: number): string | undefined {
  const { event, line } = moments[i]!;
  if (line.kind !== "return") return undefined;
  for (let j = i + 1; j < moments.length; j++) {
    const m = moments[j]!;
    if (m.event.depth > event.depth) continue;
    if (m.event.depth === event.depth) {
      if (m.event.kind === "resume" && m.line.id === line.id) continue;
      return undefined;
    }
    return m.event.kind === "resume" ? m.event.value : undefined;
  }
  return undefined;
}

function describeCall(name: string, args: Vars, again: boolean): string {
  const shown = args.map(([arg, value]) => `${arg} = ${clip(value, 40)}`).join(", ");
  if (again) return `A new call of ${name} starts with ${shown}. The earlier call waits until this one is done.`;
  return `Enter ${name || "the function"}${shown ? ` with ${shown}` : ""}.`;
}

function describeResume(finished: string | undefined, value: string): string {
  const who = finished ?? "The function";
  return NOTHING.has(value) ? `${who} is done.` : `${who} gives back ${clip(value, 40)}.`;
}

function describeLine(line: PseudoLine, c: Context): string {
  const needs = `we first need ${c.callee}`;
  switch (line.kind) {
    case "function":
      return `Define ${line.name}. Its code runs only when something calls it.`;
    case "class":
      return `Define the class ${line.name}.`;
    case "if": {
      if (c.callee) return `To check ${line.cond}, ${needs}.`;
      if (c.inside === undefined) return `Check whether ${line.cond}.`;
      const word = line.text.startsWith("ELSE IF") ? "ELSE IF" : "IF";
      return c.inside ? `Is ${line.cond}? Yes, so we go inside the ${word}.` : `Is ${line.cond}? No, so we skip it.`;
    }
    case "loop": {
      if (line.cond !== undefined) {
        if (c.callee) return `To check ${line.cond}, ${needs}.`;
        if (c.inside === undefined) return `Check whether ${line.cond}.`;
        if (!c.inside) return `Is ${line.cond}? No, so the loop ends.`;
        return `Is ${line.cond}? Yes, so we ${c.again ? "go around the loop again" : "enter the loop"}.`;
      }
      if (c.callee) return `To get the values to loop over, ${needs}.`;
      if (c.inside === false) return c.changes.length ? `The loop is done (${list(c.changes, "is now")}).` : "The loop is done.";
      const lead = c.again ? "Next round of the loop" : "Start the loop";
      return c.changes.length ? `${lead}: ${list(c.changes, c.again ? "is now" : "is")}.` : `${lead}.`;
    }
    case "return":
      if (c.callee) return `To work out the value to return, ${needs}.`;
      if (c.returned === undefined) return `${sentence(line.text)}.`;
      return NOTHING.has(c.returned) ? "Leave the function and go back to the caller." : `Return ${clip(c.returned, 40)} to the caller.`;
    case "print":
      if (c.callee) return `To print, ${needs}.`;
      if (c.output === null) return "Print.";
      return c.output === "" ? "Print an empty line." : `Print ${quote(c.output)}.`;
    case "set":
      if (c.callee) return `To work out the new value, ${needs}.`;
      return c.changes.length ? describeSet(line.text, c.changes) : "Nothing changes: it already had that value.";
    case "swap":
      return c.changes.length ? `Swap them: ${list(c.changes, "is now")}.` : "Swap them. Both hold the same value, so nothing changes.";
    case "call":
      if (c.callee) return `This line calls ${c.callee}.`;
      if (c.changes.length) return `Now ${list(c.changes, "is")}.`;
      return c.resumed ? "" : "Run this line. No variable changes.";
    case "break":
      return "Break out of the loop.";
    case "continue":
      return "Skip the rest of this round and go to the next one.";
    case "other":
      if (c.callee) return `This line first needs ${c.callee}.`;
      if (c.changes.length) return `Now ${list(c.changes, "is")}.`;
      if (c.output !== null) return `It prints ${quote(c.output)}.`;
      return c.resumed ? "" : describeOther(line.text);
  }
}

const OTHER_LINES: [RegExp, (match: RegExpMatchArray) => string][] = [
  [/^TRY$/, () => "Try the block below. If it hits an error, jump to the part that handles errors."],
  [/^(EXCEPT|CATCH)/, () => "An error happened in the TRY block, so this part handles it."],
  [/^(THROW|RAISE) (.+)/, (m) => `Raise an error on purpose: ${m[2]}.`],
  [/^IMPORT (.+)/, (m) => `Load ${m[1]} so the code can use it.`],
  [/^DO NOTHING$/, () => "Do nothing here. Python needs a line in this spot, so pass fills it."],
];

function describeOther(text: string): string {
  for (const [pattern, describe] of OTHER_LINES) {
    const match = text.match(pattern);
    if (match) return describe(match);
  }
  return `Run this line: ${text}.`;
}

/** Mentions changes and printed text that the line's own sentence didn't cover. */
function extras(line: PseudoLine, c: Context): string {
  if (c.callee) return "";
  const coversChanges = ["set", "swap", "call", "other"].includes(line.kind) || (line.kind === "loop" && line.cond === undefined);
  const coversOutput = line.kind === "print" || line.kind === "other";
  const parts: string[] = [];
  if (!coversChanges && c.changes.length) parts.push(`Now ${list(c.changes, "is")}.`);
  if (!coversOutput && c.output !== null) parts.push(`It prints ${quote(c.output)}.`);
  return parts.join(" ");
}

function describeSet(text: string, changes: Vars): string {
  const targets = (text.match(/^SET (.*?) TO /)?.[1] ?? "").split(/, | AND /);
  const direct = changes.filter(([name]) => targets.includes(name));
  const others = changes.filter(([name]) => !targets.includes(name));
  return [direct.length && `Set ${list(direct, "to")}.`, others.length && `Now ${list(others, "is")}.`].filter(Boolean).join(" ");
}

const PLAIN_ERRORS: Record<string, string> = {
  ZeroDivisionError: "You can't divide by zero.",
  NameError: "That name doesn't exist yet. Check the spelling, or give it a value before this line.",
  ReferenceError: "That name doesn't exist here. Check the spelling, or declare it before this line.",
  TypeError: "A value was used in a way its type doesn't allow.",
  IndexError: "The position is past the end. A list with n items has positions 0 to n - 1.",
  KeyError: "That key isn't in the dictionary.",
  ValueError: "The value has the right type but doesn't make sense here.",
  AttributeError: "That value doesn't have this attribute or method.",
  RecursionError: "The function kept calling itself and never stopped. Check the base case.",
  RangeError: "A value was out of range. If the call stack is too big, a function kept calling itself and never stopped.",
  ModuleNotFoundError: "That module isn't available in the browser version of Python.",
};

function describeError(language: LocalLanguage, error: NonNullable<RawTrace["error"]>): string {
  if (error.name === "InputNotSupported") return `${language} stopped on this line. ${error.message}`;
  const message = error.message ? `${error.name}: ${error.message}` : error.name;
  const plain = PLAIN_ERRORS[error.name];
  return `${language} stopped with an error on this line. ${sentence(message)}.${plain ? ` ${plain}` : ""}`;
}

function summarize(count: number, stopped: boolean, error: RawTrace["error"], moments: Moment[], pseudo: Pseudo): string {
  const parts = [
    stopped
      ? `Ran ${stepCount(count)} in your browser, then stopped the program because it kept going.`
      : `Ran ${stepCount(count)} in your browser.`,
  ];
  if (error) parts.push(`It ended with an error (${error.name}).`);
  const functions = pseudo.lines.flatMap((l) => (l.kind === "function" && l.indent === 0 ? [l.name] : []));
  if (functions.length && !moments.some((m) => m.event.kind === "call")) {
    const them = functions.length > 1 ? "them" : "it";
    parts.push(`The code defines ${functions.join(", ")} but never calls ${them}. Add a call at the bottom, like ${functions[0]}(…), to watch it run.`);
  }
  parts.push("No AI used.");
  return parts.join(" ");
}

function stepCount(count: number): string {
  return count === 1 ? "1 step" : `${count} steps`;
}

function topLevelCalls(moments: Moment[]): string {
  const labels = [
    ...new Set(moments.flatMap((m) => (m.event.kind === "call" && m.event.depth === 1 && m.event.name ? [callLabel(m.event.name, m.vars)] : []))),
  ];
  return labels.length > 3 ? `${labels.slice(0, 3).join(", ")}, …` : labels.join(", ");
}

function list(vars: Vars, verb: string): string {
  const items = vars.map(([name, value]) => `${name} ${verb} ${clip(value, 40)}`);
  return items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : (items[0] ?? "");
}

function quote(output: string): string {
  const [first = ""] = output.split("\n");
  const more = output.includes("\n") ? " (and more lines)" : "";
  return `"${clip(first, 60)}"${more}`;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** "RETURN x" becomes "Return x": a pseudocode line read as a sentence. */
function sentence(text: string): string {
  return text.replace(/[.\s]+$/, "").replace(/^[A-Z]+\b/, (word) => word[0] + word.slice(1).toLowerCase());
}

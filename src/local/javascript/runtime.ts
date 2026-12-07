import type { Limits, RawTrace, TraceEvent, Vars } from "../trace";

type Snap = () => Vars;

type Frame = {
  /** The loc and variable reader of the statement this frame is running, for the resume after a call. */
  loc: number;
  snap: Snap;
  /** The frame's latest event, still waiting for its after-the-step variables. */
  waiting: { event: TraceEvent; snap: Snap } | null;
  value: unknown;
  unwinding: boolean;
  /** Entered while VisualCode itself was reading values (a getter): records nothing. */
  silent: boolean;
};

const STOP = Symbol("VisualCode stop");

/** Runs code from instrument() and records its trace. Call it inside a worker: the code may loop forever. */
export function runInstrumented(code: string, limits: Limits): RawTrace {
  const events: TraceEvent[] = [];
  const frames: Frame[] = [frame(-1, () => [], false)];
  let printed = "";
  let stopped = false;
  let reading = 0;
  let ticks = 0;
  const started = performance.now();

  const top = () => frames[frames.length - 1]!;

  function close(f: Frame) {
    if (!f.waiting) return;
    f.waiting.event.vars = f.waiting.snap();
    f.waiting = null;
  }

  function stop(): never {
    stopped = true;
    frames.forEach(close);
    throw STOP;
  }

  function tick() {
    if (stopped) throw STOP;
    if (++ticks % 200 === 0 && performance.now() - started > limits.seconds * 1000) stop();
  }

  function record(f: Frame, event: TraceEvent, snap: Snap) {
    const last = events.at(-1);
    if (last) last.out += printed;
    printed = "";
    if (events.length >= limits.events) stop();
    events.push(event);
    f.waiting = { event, snap };
  }

  const vc = {
    s(loc: number, snap: Snap) {
      if (reading) return;
      tick();
      const f = top();
      f.loc = loc;
      f.snap = snap;
      const open = f.waiting;
      if (open?.event.kind === "line" && open.event.loc === loc) {
        open.snap = snap;
        return;
      }
      close(f);
      record(f, { kind: "line", loc, depth: frames.length - 1, vars: [], out: "" }, snap);
    },
    e(loc: number, name: string, snap: Snap) {
      if (reading) {
        frames.push(frame(loc, snap, true));
        return;
      }
      tick();
      close(top());
      const f = frame(loc, snap, false);
      frames.push(f);
      record(f, { kind: "call", loc, depth: frames.length - 1, name, vars: [], out: "" }, snap);
    },
    r(value: unknown) {
      top().value = value;
      return value;
    },
    u() {
      top().unwinding = true;
    },
    l() {
      const f = frames.pop()!;
      if (stopped || f.silent) return;
      close(f);
      if (f.unwinding) return;
      const caller = top();
      record(caller, { kind: "resume", loc: caller.loc, depth: frames.length - 1, value: read(f.value), vars: [], out: "" }, caller.snap);
    },
    v(names: string[], getters: (() => unknown)[]): Vars {
      const vars: Vars = [];
      names.forEach((name, i) => {
        let value: unknown;
        try {
          value = getters[i]!();
        } catch {
          return; // declared further down (let/const before their line): not a variable yet
        }
        if (typeof value !== "function") vars.push([name, read(value)]);
      });
      return vars;
    },
  };

  function read(value: unknown): string {
    reading++;
    try {
      return formatValue(value);
    } finally {
      reading--;
    }
  }

  function print(...args: unknown[]) {
    if (stopped) return;
    printed += args.map((a) => (typeof a === "string" ? a : read(a))).join(" ") + "\n";
  }
  const fakeConsole = { log: print, info: print, warn: print, error: print, debug: print };

  let error: RawTrace["error"] = null;
  try {
    new Function("__vc", "console", code)(vc, fakeConsole);
  } catch (thrown) {
    if (!stopped) error = thrown instanceof Error ? { name: thrown.name, message: thrown.message } : { name: "Error", message: read(thrown) };
  }
  frames.forEach(close);
  const last = events.at(-1);
  if (last) last.out += printed;
  return { events, error, truncated: stopped };
}

function frame(loc: number, snap: Snap, silent: boolean): Frame {
  return { loc, snap, waiting: null, value: undefined, unwinding: false, silent };
}

const MAX_ITEMS = 12;

/** Formats a value the way a beginner would write it: [1, 2], { a: 1 }, "text". */
export function formatValue(value: unknown): string {
  const text = format(value, 0, new Set());
  return text.length <= 80 ? text : `${text.slice(0, 79)}…`;
}

function format(value: unknown, depth: number, seen: Set<object>): string {
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "number":
      return Object.is(value, -0) ? "-0" : String(value);
    case "bigint":
      return `${value}n`;
    case "boolean":
    case "undefined":
      return String(value);
    case "symbol":
      return value.toString();
    case "function":
      return value.name ? `function ${value.name}` : "function";
  }
  if (value === null) return "null";
  const object = value as object;
  if (seen.has(object)) return "[circular]";
  if (depth >= 3) return Array.isArray(object) ? "[…]" : "{…}";
  seen.add(object);
  try {
    const items = (entries: string[], total: number) => (total > MAX_ITEMS ? [...entries.slice(0, MAX_ITEMS), "…"] : entries).join(", ");
    if (Array.isArray(object)) return `[${items(object.slice(0, MAX_ITEMS).map((v) => format(v, depth + 1, seen)), object.length)}]`;
    if (object instanceof Map) {
      const shown = [...object].slice(0, MAX_ITEMS).map(([k, v]) => `${format(k, depth + 1, seen)} => ${format(v, depth + 1, seen)}`);
      return `Map(${object.size}) {${shown.length ? ` ${items(shown, object.size)} ` : ""}}`;
    }
    if (object instanceof Set) {
      const shown = [...object].slice(0, MAX_ITEMS).map((v) => format(v, depth + 1, seen));
      return `Set(${object.size}) {${shown.length ? ` ${items(shown, object.size)} ` : ""}}`;
    }
    if (object instanceof Date) return object.toISOString();
    if (object instanceof RegExp) return String(object);
    if (object instanceof Error) return `${object.name}: ${object.message}`;
    const own = Object.entries(object);
    const shown = own.slice(0, MAX_ITEMS).map(([k, v]) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${format(v, depth + 1, seen)}`);
    const proto = Object.getPrototypeOf(object);
    const name = proto && proto !== Object.prototype ? (proto.constructor?.name ?? "") : "";
    const body = shown.length ? `{ ${items(shown, own.length)} }` : "{}";
    return name ? `${name} ${body}` : body;
  } finally {
    seen.delete(object);
  }
}

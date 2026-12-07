import type { Binding, HeapObject, RuntimeSnapshot, RuntimeValue, StackFrame } from "../../heap";
import type { Limits, RawTrace, TraceEvent, Vars } from "../trace";

type RawVars = [string, unknown][];
type Snap = () => RawVars;

type Frame = {
  id: string;
  name: string;
  isGlobal: boolean;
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
const MAX_HEAP_ITEMS = 40;

class JsHeapRegistry {
  private ids = new WeakMap<object, string>();
  private nextId = 1;

  private idFor(obj: object): string {
    let hid = this.ids.get(obj);
    if (!hid) {
      hid = String(this.nextId++);
      this.ids.set(obj, hid);
    }
    return hid;
  }

  encode(value: unknown, heap: Record<string, HeapObject>, visiting = new Set<string>()): RuntimeValue {
    if (value === null) return { kind: "primitive", type: "null", value: "null" };
    switch (typeof value) {
      case "undefined":
        return { kind: "primitive", type: "undefined", value: "undefined" };
      case "boolean":
        return { kind: "primitive", type: "bool", value: String(value) };
      case "number":
        return { kind: "primitive", type: "number", value: Object.is(value, -0) ? "-0" : String(value) };
      case "bigint":
        return { kind: "primitive", type: "bigint", value: `${value}n` };
      case "symbol":
        return { kind: "primitive", type: "symbol", value: value.toString() };
      case "string":
        return { kind: "primitive", type: "string", value: value.length <= 200 ? value : `${value.slice(0, 199)}…` };
    }

    const obj = value as object;
    const hid = this.idFor(obj);
    if (hid in heap || visiting.has(hid)) return { kind: "ref", id: hid };

    visiting.add(hid);
    try {
      if (typeof value === "function") {
        heap[hid] = { id: hid, type: "function", name: value.name ? `${value.name}()` : "(anonymous)" };
        return { kind: "ref", id: hid };
      }
      if (Array.isArray(obj)) {
        const items = obj.slice(0, MAX_HEAP_ITEMS).map((v) => this.encode(v, heap, visiting));
        heap[hid] = obj.length > MAX_HEAP_ITEMS ? { id: hid, type: "array", items, truncated: true } : { id: hid, type: "array", items };
        return { kind: "ref", id: hid };
      }
      if (obj instanceof Set) {
        const all = [...obj];
        const items = all.slice(0, MAX_HEAP_ITEMS).map((v) => this.encode(v, heap, visiting));
        heap[hid] = all.length > MAX_HEAP_ITEMS ? { id: hid, type: "set", items, truncated: true } : { id: hid, type: "set", items };
        return { kind: "ref", id: hid };
      }
      if (obj instanceof Map) {
        const all = [...obj];
        const entries = all.slice(0, MAX_HEAP_ITEMS).map(([k, v]) => ({
          key: this.encode(k, heap, visiting),
          value: this.encode(v, heap, visiting),
        }));
        heap[hid] = all.length > MAX_HEAP_ITEMS ? { id: hid, type: "map", entries, truncated: true } : { id: hid, type: "map", entries };
        return { kind: "ref", id: hid };
      }
      if (obj instanceof Date || obj instanceof RegExp || obj instanceof Error) {
        heap[hid] = { id: hid, type: "other", typeName: obj.constructor?.name ?? "Object", repr: formatValue(obj) };
        return { kind: "ref", id: hid };
      }

      const own = Object.entries(obj);
      const proto = Object.getPrototypeOf(obj);
      const className = proto && proto !== Object.prototype ? (proto.constructor?.name ?? "") : "";
      if (className) {
        const fields = own.slice(0, MAX_HEAP_ITEMS).map(([name, v]) => ({ name, value: this.encode(v, heap, visiting) }));
        heap[hid] = own.length > MAX_HEAP_ITEMS
          ? { id: hid, type: "instance", className, fields, truncated: true }
          : { id: hid, type: "instance", className, fields };
      } else {
        const entries = own.slice(0, MAX_HEAP_ITEMS).map(([k, v]) => ({
          key: { kind: "primitive" as const, type: "string" as const, value: k },
          value: this.encode(v, heap, visiting),
        }));
        heap[hid] = own.length > MAX_HEAP_ITEMS
          ? { id: hid, type: "object", entries, truncated: true }
          : { id: hid, type: "object", entries };
      }
      return { kind: "ref", id: hid };
    } finally {
      visiting.delete(hid);
    }
  }
}

/** Runs code from instrument() and records its trace. Call it inside a worker: the code may loop forever. */
export function runInstrumented(code: string, limits: Limits): RawTrace {
  const events: TraceEvent[] = [];
  const frames: Frame[] = [frame("f0", "<global>", true, -1, () => [], false)];
  const registry = new JsHeapRegistry();
  let nextFrameId = 1;
  let printed = "";
  let stopped = false;
  let reading = 0;
  let ticks = 0;
  const started = performance.now();

  const top = () => frames[frames.length - 1]!;

  function toStringVars(raw: RawVars): Vars {
    const out: Vars = [];
    for (const [name, value] of raw) {
      if (typeof value !== "function") out.push([name, formatValue(value)]);
    }
    return out;
  }

  function snapshotState(upTo: Frame, hasReturn: boolean, topRaw: RawVars): RuntimeSnapshot {
    const heap: Record<string, HeapObject> = {};
    const outFrames: StackFrame[] = [];
    for (const f of frames) {
      if (f.silent) continue;
      const raw = f === upTo ? topRaw : f.snap();
      const locals: Binding[] = [];
      for (const [name, value] of raw) {
        if (typeof value === "function" && f.isGlobal) {
          locals.push({ name, value: registry.encode(value, heap) });
        } else if (typeof value !== "function") {
          locals.push({ name, value: registry.encode(value, heap) });
        }
      }
      const entry: StackFrame = {
        id: f.id,
        name: f.name,
        isGlobal: f.isGlobal,
        locals,
      };
      if (f === upTo && hasReturn && !f.isGlobal && !f.unwinding) {
        entry.returnValue = registry.encode(f.value, heap);
      }
      outFrames.push(entry);
      if (f === upTo) break;
    }
    return { frames: outFrames, heap };
  }

  function close(f: Frame, hasReturn = false) {
    if (!f.waiting) return;
    reading++;
    try {
      const raw = f.waiting.snap();
      f.waiting.event.vars = toStringVars(raw);
      f.waiting.event.state = snapshotState(f, hasReturn, raw);
      f.waiting = null;
    } finally {
      reading--;
    }
  }

  function stop(): never {
    stopped = true;
    frames.forEach((f) => close(f));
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
        frames.push(frame("silent", name, false, loc, snap, true));
        return;
      }
      tick();
      close(top());
      const f = frame(`f${nextFrameId++}`, name || "<anonymous>", false, loc, snap, false);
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
      close(f, !f.unwinding);
      if (f.unwinding) return;
      const caller = top();
      record(caller, { kind: "resume", loc: caller.loc, depth: frames.length - 1, value: read(f.value), vars: [], out: "" }, caller.snap);
    },
    v(names: string[], getters: (() => unknown)[]): RawVars {
      const vars: RawVars = [];
      names.forEach((name, i) => {
        let value: unknown;
        try {
          value = getters[i]!();
        } catch {
          return; // declared further down (let/const before their line): not a variable yet
        }
        vars.push([name, value]);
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
  frames.forEach((f) => close(f));
  const last = events.at(-1);
  if (last) last.out += printed;
  return { events, error, truncated: stopped };
}

function frame(id: string, name: string, isGlobal: boolean, loc: number, snap: Snap, silent: boolean): Frame {
  return { id, name, isGlobal, loc, snap, waiting: null, value: undefined, unwinding: false, silent };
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

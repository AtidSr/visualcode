"""Turns Python source into pseudocode and a recorded run, with no AI.

The browser worker loads this file into Pyodide and calls run_lesson(). The
result is JSON in the shape of src/local/trace.ts (RunResult).
"""

import ast
import builtins
import json
import reprlib
import sys
import time
import types

FILENAME = "<main>"


# ---------- Pseudocode ----------

BINARY = {
    ast.Add: ("+", 10), ast.Sub: ("-", 10), ast.Mult: ("×", 11), ast.Div: ("/", 11),
    ast.FloorDiv: ("//", 11), ast.Mod: ("mod", 11), ast.MatMult: ("@", 11), ast.Pow: ("**", 13),
    ast.LShift: ("<<", 9), ast.RShift: (">>", 9), ast.BitOr: ("|", 6), ast.BitXor: ("^", 7), ast.BitAnd: ("&", 8),
}
COMPARE = {
    ast.Eq: "=", ast.NotEq: "≠", ast.Lt: "<", ast.LtE: "<=", ast.Gt: ">", ast.GtE: ">=",
    ast.Is: "is", ast.IsNot: "is not", ast.In: "in", ast.NotIn: "not in",
}
UNARY = {ast.USub: "-", ast.UAdd: "+", ast.Invert: "~"}
ATOM = 20


def is_len(node):
    return (
        isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "len"
        and len(node.args) == 1 and not node.keywords
    )


def precedence(node):
    if isinstance(node, (ast.Lambda, ast.IfExp, ast.NamedExpr)):
        return 0
    if isinstance(node, ast.BoolOp):
        return 1 if isinstance(node.op, ast.Or) else 2
    if isinstance(node, ast.UnaryOp):
        return 3 if isinstance(node.op, ast.Not) else 12
    if isinstance(node, ast.Compare):
        return 4
    if isinstance(node, ast.BinOp):
        return BINARY[type(node.op)][1]
    if is_len(node):
        return 12
    return ATOM


def ex(node, at_least=0):
    """Prints an expression for pseudocode: = for ==, AND/OR/NOT, × for *, length of x for len(x)."""
    text = _ex(node)
    return f"({text})" if precedence(node) < at_least else text


def _ex(node):
    if isinstance(node, ast.BinOp):
        symbol, p = BINARY[type(node.op)]
        left, right = (p + 1, p) if isinstance(node.op, ast.Pow) else (p, p + 1)
        return f"{ex(node.left, left)} {symbol} {ex(node.right, right)}"
    if isinstance(node, ast.BoolOp):
        word = " OR " if isinstance(node.op, ast.Or) else " AND "
        return word.join(ex(v, precedence(node) + 1) for v in node.values)
    if isinstance(node, ast.UnaryOp):
        if isinstance(node.op, ast.Not):
            return f"NOT {ex(node.operand, 3)}"
        return f"{UNARY[type(node.op)]}{ex(node.operand, 12)}"
    if isinstance(node, ast.Compare):
        parts = [ex(node.left, 5)]
        for op, right in zip(node.ops, node.comparators):
            parts += [COMPARE[type(op)], ex(right, 5)]
        return " ".join(parts)
    if is_len(node):
        return f"length of {ex(node.args[0], 12)}"
    if isinstance(node, ast.Call) and not any(isinstance(a, ast.Starred) for a in node.args):
        args = [ex(a) for a in node.args] + [
            f"{k.arg}={ex(k.value)}" if k.arg else f"**{ex(k.value)}" for k in node.keywords
        ]
        return f"{ex(node.func, ATOM)}({', '.join(args)})"
    if isinstance(node, ast.Attribute):
        return f"{ex(node.value, ATOM)}.{node.attr}"
    if isinstance(node, ast.Subscript) and not isinstance(node.slice, (ast.Slice, ast.Tuple)):
        return f"{ex(node.value, ATOM)}[{ex(node.slice)}]"
    if isinstance(node, ast.List):
        return f"[{', '.join(ex(e) for e in node.elts)}]"
    return ast.unparse(node)


def targets(node):
    if isinstance(node, (ast.Tuple, ast.List)):
        return ", ".join(targets(e) for e in node.elts)
    return ex(node)


def values(node):
    if isinstance(node, ast.Tuple):
        return ", ".join(ex(e) for e in node.elts)
    return ex(node)


def int_value(node):
    if isinstance(node, ast.Constant) and type(node.value) is int:
        return node.value
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub) and int_value(node.operand) is not None:
        return -int_value(node.operand)
    return None


def shifted(node, by):
    """Prints node + by, folding constants: shifted(n - 1, -1) is "n - 2"."""
    if int_value(node) is not None:
        return str(int_value(node) + by)
    if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Add, ast.Sub)) and int_value(node.right) is not None:
        k = int_value(node.right) * (1 if isinstance(node.op, ast.Add) else -1) + by
        base = ex(node.left, 10)
        return base if k == 0 else f"{base} {'+' if k > 0 else '-'} {abs(k)}"
    return f"{ex(node, 11)} {'+' if by > 0 else '-'} {abs(by)}"


def for_text(node):
    target = targets(node.target)
    it = node.iter
    if (
        isinstance(it, ast.Call) and isinstance(it.func, ast.Name) and it.func.id == "range"
        and not it.keywords and 1 <= len(it.args) <= 3 and not any(isinstance(a, ast.Starred) for a in it.args)
    ):
        start = ex(it.args[0]) if len(it.args) > 1 else "0"
        stop = it.args[1] if len(it.args) > 1 else it.args[0]
        step = int_value(it.args[2]) if len(it.args) == 3 else 1
        if step == 1:
            return f"FOR {target} FROM {start} TO {shifted(stop, -1)}"
        if step == -1:
            return f"FOR {target} FROM {start} DOWN TO {shifted(stop, 1)}"
        if step is not None and step > 0:
            return f"FOR {target} FROM {start} TO {shifted(stop, -1)} STEP {step}"
    return f"FOR EACH {target} IN {ex(it)}"


def has_compare(node):
    if node is None:
        return False
    if isinstance(node, ast.Compare):
        return True
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
        return False
    return any(has_compare(child) for child in ast.iter_child_nodes(node))


class Pseudo:
    def __init__(self, source):
        self.source_lines = source.splitlines()
        self.lines = []
        self.spans = []

    def add(self, span, indent, text, kind, **extra):
        line_id = len(self.lines) + 1
        entry = {"id": line_id, "text": text, "indent": indent, "kind": kind}
        for k, v in extra.items():
            if v is not None:
                entry[k] = v
        self.lines.append(entry)
        if span:
            self.spans.append([span[0], span[1], line_id])

    def block(self, statements, indent):
        for statement in statements:
            self.statement(statement, indent)

    def statement(self, s, indent):
        whole = (s.lineno, s.end_lineno)
        if isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef)):
            a = s.args
            params = [p.arg for p in a.posonlyargs + a.args]
            params += [f"*{a.vararg.arg}"] if a.vararg else []
            params += [p.arg for p in a.kwonlyargs]
            params += [f"**{a.kwarg.arg}"] if a.kwarg else []
            self.add(header(s), indent, f"FUNCTION {s.name}({', '.join(params)})", "function", name=s.name)
            self.block(s.body, indent + 1)
        elif isinstance(s, ast.ClassDef):
            self.add(header(s), indent, f"CLASS {s.name}", "class", name=s.name)
            self.block(s.body, indent + 1)
        elif isinstance(s, ast.Return):
            cmp_flag = True if (s.value and has_compare(s.value)) else None
            self.add(whole, indent, f"RETURN {ex(s.value)}" if s.value else "RETURN", "return", hasCompare=cmp_flag)
        elif isinstance(s, ast.Assign):
            self.assign(s, whole, indent)
        elif isinstance(s, ast.AugAssign):
            text = ex(ast.BinOp(left=s.target, op=s.op, right=s.value))
            self.add(whole, indent, f"SET {ex(s.target)} TO {text}", "set")
        elif isinstance(s, ast.AnnAssign):
            if s.value:
                cmp_flag = True if has_compare(s.value) else None
                self.add(whole, indent, f"SET {ex(s.target)} TO {ex(s.value)}", "set", hasCompare=cmp_flag)
            else:
                self.add(whole, indent, f"DECLARE {ex(s.target)}", "other")
        elif isinstance(s, (ast.For, ast.AsyncFor)):
            self.add(header(s), indent, for_text(s), "loop")
            self.block(s.body, indent + 1)
            self.orelse(s.orelse, indent)
        elif isinstance(s, ast.While):
            cond = ex(s.test)
            cmp_flag = True if has_compare(s.test) else None
            self.add(header(s), indent, f"WHILE {cond}", "loop", cond=cond, hasCompare=cmp_flag)
            self.block(s.body, indent + 1)
            self.orelse(s.orelse, indent)
        elif isinstance(s, ast.If):
            self.if_chain(s, indent, "IF")
        elif isinstance(s, (ast.Try, getattr(ast, "TryStar", ast.Try))):
            self.add(header(s), indent, "TRY", "other")
            self.block(s.body, indent + 1)
            for h in s.handlers:
                caught = f"EXCEPT {ex(h.type)}" if h.type else "EXCEPT"
                self.add(header(h), indent, f"{caught} AS {h.name}" if h.name else caught, "other")
                self.block(h.body, indent + 1)
            self.orelse(s.orelse, indent)
            if s.finalbody:
                self.add(None, indent, "FINALLY", "other")
                self.block(s.finalbody, indent + 1)
        elif isinstance(s, (ast.With, ast.AsyncWith)):
            self.add(header(s), indent, f"WITH {', '.join(ast.unparse(i) for i in s.items)}", "other")
            self.block(s.body, indent + 1)
        elif isinstance(s, ast.Match):
            self.add(header(s), indent, f"MATCH {ex(s.subject)}", "other")
            for case in s.cases:
                self.add(None, indent + 1, f"CASE {ast.unparse(case.pattern)}", "other")
                self.block(case.body, indent + 2)
        elif isinstance(s, ast.Expr):
            self.expression(s, whole, indent)
        elif isinstance(s, ast.Break):
            self.add(whole, indent, "BREAK", "break")
        elif isinstance(s, ast.Continue):
            self.add(whole, indent, "CONTINUE", "continue")
        elif isinstance(s, ast.Pass):
            self.add(whole, indent, "DO NOTHING", "other")
        elif isinstance(s, ast.Raise):
            self.add(whole, indent, f"RAISE {ex(s.exc)}" if s.exc else "RAISE", "other")
        elif isinstance(s, ast.Assert):
            self.add(whole, indent, f"CHECK THAT {ex(s.test)}", "other")
        elif isinstance(s, (ast.Import, ast.ImportFrom)):
            self.add(whole, indent, f"IMPORT {', '.join(n.name for n in s.names)}", "other")
        else:
            self.add(whole, indent, self.source_lines[s.lineno - 1].strip(), "other")

    def assign(self, s, whole, indent):
        target, value = s.targets[0], s.value
        if (
            len(s.targets) == 1 and isinstance(target, (ast.Tuple, ast.List)) and isinstance(value, (ast.Tuple, ast.List))
            and len(target.elts) == 2 and len(value.elts) == 2
            and ast.unparse(target.elts[0]) == ast.unparse(value.elts[1])
            and ast.unparse(target.elts[1]) == ast.unparse(value.elts[0])
        ):
            self.add(whole, indent, f"SWAP {ex(target.elts[0])} AND {ex(target.elts[1])}", "swap")
            return
        names = " AND ".join(targets(t) for t in s.targets)
        cmp_flag = True if has_compare(value) else None
        self.add(whole, indent, f"SET {names} TO {values(value)}", "set", hasCompare=cmp_flag)

    def expression(self, s, whole, indent):
        value = s.value
        if isinstance(value, ast.Constant) and isinstance(value.value, str):
            return  # a docstring or a bare string does nothing
        cmp_flag = True if has_compare(value) else None
        if isinstance(value, ast.Call) and isinstance(value.func, ast.Name) and value.func.id == "print":
            shown = [ex(a) for a in value.args]
            self.add(whole, indent, f"PRINT {', '.join(shown)}" if shown else "PRINT", "print", hasCompare=cmp_flag)
        elif isinstance(value, ast.Call):
            self.add(whole, indent, f"CALL {ex(value)}", "call", hasCompare=cmp_flag)
        else:
            self.add(whole, indent, ex(value), "other", hasCompare=cmp_flag)

    def if_chain(self, s, indent, word):
        cond = ex(s.test)
        cmp_flag = True if has_compare(s.test) else None
        self.add(header(s), indent, f"{word} {cond} THEN", "if", cond=cond, hasCompare=cmp_flag)
        self.block(s.body, indent + 1)
        rest = s.orelse
        if len(rest) == 1 and isinstance(rest[0], ast.If) and self.source_lines[rest[0].lineno - 1].lstrip().startswith("elif"):
            self.if_chain(rest[0], indent, "ELSE IF")
        else:
            self.orelse(rest, indent)

    def orelse(self, statements, indent):
        if statements:
            self.add(None, indent, "ELSE", "other")
            self.block(statements, indent + 1)


def header(node):
    """The source lines of a compound statement's header: decorators through the line before its body."""
    first = min([d.lineno for d in getattr(node, "decorator_list", [])] + [node.lineno])
    return (first, max(node.lineno, node.body[0].lineno - 1))


def build_pseudo(tree, source):
    pseudo = Pseudo(source)
    pseudo.block(tree.body, 0)
    return {"lines": pseudo.lines, "spans": pseudo.spans}


# ---------- Tracing ----------

class Stop(BaseException):
    """Raised from the tracer to end a run that hit the event or time limit."""


class InputNotSupported(Exception):
    pass


def no_input(prompt=""):
    raise InputNotSupported("input() can't wait for typing here. Put the value in the code instead, like name = 'Ada'.")


class Capture:
    def __init__(self):
        self.parts = []

    def write(self, text):
        self.parts.append(text)
        return len(text)

    def flush(self):
        pass

    def take(self):
        text = "".join(self.parts)
        self.parts.clear()
        return text


class ShortRepr(reprlib.Repr):
    def __init__(self):
        super().__init__(maxlevel=3, maxlist=12, maxtuple=12, maxdict=8, maxset=8, maxstring=60, maxother=60)

    def repr_instance(self, value, level):
        if type(value).__repr__ is object.__repr__ and hasattr(value, "__dict__"):
            fields = ", ".join(f"{k}={self.repr1(v, level - 1)}" for k, v in vars(value).items())
            return f"{type(value).__name__}({fields})"
        return super().repr_instance(value, level)


short_repr = ShortRepr()


def fmt(value):
    text = short_repr.repr(value)
    return text if len(text) <= 80 else text[:79] + "…"


HIDDEN = (types.ModuleType, types.FunctionType, types.BuiltinFunctionType, types.MethodType, type)
UNTRACED = {"<genexpr>", "<listcomp>", "<dictcomp>", "<setcomp>"}
MAX_HEAP_ITEMS = 40


def snapshot(frame):
    return [
        [name, fmt(value)]
        for name, value in frame.f_locals.items()
        if not name.startswith("__") and not isinstance(value, HIDDEN)
    ]


def function_signature(fn):
    code = fn.__code__
    argc = code.co_argcount + code.co_kwonlyargcount
    params = list(code.co_varnames[:code.co_argcount])
    if code.co_flags & 0x04:
        params.append("*" + code.co_varnames[argc])
    kw_start = code.co_argcount
    params.extend(code.co_varnames[kw_start:argc])
    if code.co_flags & 0x08:
        kw_idx = argc + (1 if (code.co_flags & 0x04) else 0)
        params.append("**" + code.co_varnames[kw_idx])
    return f"{fn.__name__}({', '.join(params)})"


def instance_attrs(value):
    attrs = []
    if hasattr(value, "__dict__"):
        for k, v in vars(value).items():
            if not k.startswith("__"):
                attrs.append((k, v))
    else:
        slots = getattr(type(value), "__slots__", ())
        if isinstance(slots, str):
            slots = (slots,)
        for k in slots:
            if not k.startswith("__") and hasattr(value, k):
                attrs.append((k, getattr(value, k)))
    return attrs


class HeapRegistry:
    def __init__(self, limit=5000):
        self._entries = {}
        self._next = 1
        self._limit = limit

    def id_for(self, obj):
        key = id(obj)
        hit = self._entries.get(key)
        if hit is not None and hit[0] is obj:
            return hit[1]
        hid = str(self._next)
        self._next += 1
        if len(self._entries) < self._limit:
            self._entries[key] = (obj, hid)
        return hid

    def encode(self, val, heap, visiting=None):
        if val is None:
            return {"kind": "primitive", "type": "none", "value": "None"}
        if type(val) is bool:
            return {"kind": "primitive", "type": "bool", "value": "True" if val else "False"}
        if isinstance(val, int):
            return {"kind": "primitive", "type": "int", "value": str(val)}
        if isinstance(val, float):
            return {"kind": "primitive", "type": "float", "value": repr(val)}
        if isinstance(val, str):
            text = val if len(val) <= 200 else val[:199] + "…"
            return {"kind": "primitive", "type": "string", "value": text}

        hid = self.id_for(val)
        if visiting is None:
            visiting = set()
        if hid in heap or hid in visiting:
            return {"kind": "ref", "id": hid}

        visiting.add(hid)
        try:
            if isinstance(val, list):
                items = [self.encode(item, heap, visiting) for item in val[:MAX_HEAP_ITEMS]]
                obj = {"id": hid, "type": "list", "items": items}
                if len(val) > MAX_HEAP_ITEMS:
                    obj["truncated"] = True
                heap[hid] = obj
            elif isinstance(val, tuple):
                items = [self.encode(item, heap, visiting) for item in val[:MAX_HEAP_ITEMS]]
                obj = {"id": hid, "type": "tuple", "items": items}
                if len(val) > MAX_HEAP_ITEMS:
                    obj["truncated"] = True
                heap[hid] = obj
            elif isinstance(val, set):
                raw = list(val)
                items = [self.encode(item, heap, visiting) for item in raw[:MAX_HEAP_ITEMS]]
                obj = {"id": hid, "type": "set", "items": items}
                if len(raw) > MAX_HEAP_ITEMS:
                    obj["truncated"] = True
                heap[hid] = obj
            elif isinstance(val, dict):
                raw = list(val.items())
                entries = [{"key": self.encode(k, heap, visiting), "value": self.encode(v, heap, visiting)} for k, v in raw[:MAX_HEAP_ITEMS]]
                obj = {"id": hid, "type": "dict", "entries": entries}
                if len(raw) > MAX_HEAP_ITEMS:
                    obj["truncated"] = True
                heap[hid] = obj
            elif isinstance(val, types.FunctionType):
                heap[hid] = {"id": hid, "type": "function", "name": function_signature(val)}
            elif isinstance(val, type):
                heap[hid] = {"id": hid, "type": "class", "name": val.__name__}
            elif hasattr(val, "__dict__") or hasattr(type(val), "__slots__"):
                raw = instance_attrs(val)
                fields = [{"name": k, "value": self.encode(v, heap, visiting)} for k, v in raw[:MAX_HEAP_ITEMS]]
                obj = {"id": hid, "type": "instance", "className": type(val).__name__, "fields": fields}
                if len(raw) > MAX_HEAP_ITEMS:
                    obj["truncated"] = True
                heap[hid] = obj
            else:
                heap[hid] = {"id": hid, "type": "other", "typeName": type(val).__name__, "repr": fmt(val)}
        finally:
            visiting.remove(hid)
        return {"kind": "ref", "id": hid}


def include_in_state(name, value):
    if name.startswith("__"):
        return False
    if isinstance(value, (types.ModuleType, types.BuiltinFunctionType)):
        return False
    if isinstance(value, type) and getattr(value, "__module__", None) != "__main__":
        return False
    return True


def snapshot_state(registry, active_frames, active_ids, return_depth=None, return_val=None):
    heap = {}
    out_frames = []
    for idx, (frame, fid) in enumerate(zip(active_frames, active_ids)):
        is_global = idx == 0
        locals_list = [
            {"name": name, "value": registry.encode(value, heap)}
            for name, value in frame.f_locals.items()
            if include_in_state(name, value)
        ]
        entry = {
            "id": fid,
            "name": "<module>" if is_global else function_name(frame.f_code),
            "isGlobal": is_global,
            "line": frame.f_lineno,
            "locals": locals_list,
        }
        if return_depth is not None and idx == return_depth:
            entry["returnValue"] = registry.encode(return_val, heap)
        out_frames.append(entry)
    return {"frames": out_frames, "heap": heap}


def function_name(code):
    return "" if code.co_name == "<lambda>" else code.co_name


def run_traced(tree, max_events, time_limit):
    """Runs the program and records one event per step.

    An event's vars are its frame's variables once the step is done. The event
    waits until its frame moves on (next line, a call out, a return, an error),
    and the snapshot taken then becomes its vars.
    """
    compiled = compile(tree, FILENAME, "exec")
    class_bodies = {
        (n.name, min([d.lineno for d in n.decorator_list] + [n.lineno]))
        for n in ast.walk(tree) if isinstance(n, ast.ClassDef)
    }
    events, frames, frame_ids, waiting, raising = [], [], [], [], []
    registry = HeapRegistry()
    next_frame_seq = 1
    capture = Capture()
    started = time.monotonic()
    ticks = 0

    def close(depth, has_return=False, return_val=None):
        if waiting[depth] is not None:
            waiting[depth]["vars"] = snapshot(frames[depth])
            waiting[depth]["state"] = snapshot_state(
                registry,
                frames[:depth + 1],
                frame_ids[:depth + 1],
                return_depth=depth if has_return else None,
                return_val=return_val,
            )
            waiting[depth] = None

    def stop():
        for depth in range(len(frames)):
            close(depth)
        raise Stop

    def record(kind, line, **extra):
        if events:
            events[-1]["out"] += capture.take()
        if len(events) >= max_events:
            stop()
        depth = len(frames) - 1
        event = {"kind": kind, "loc": line, "depth": depth, "vars": [], "out": "", **extra}
        events.append(event)
        waiting[depth] = event

    def tick():
        nonlocal ticks
        ticks += 1
        if ticks % 200 == 0 and time.monotonic() - started > time_limit:
            stop()

    def local(frame, event, arg):
        tick()
        depth = len(frames) - 1
        if event == "line":
            raising[depth] = False
            last = waiting[depth]
            repeat = last is not None and last["kind"] == "line" and last["loc"] == frame.f_lineno
            if not repeat and frame.f_code.co_name != "<lambda>":
                close(depth)
                record("line", frame.f_lineno)
        elif event == "exception":
            raising[depth] = True
            close(depth)
        elif event == "return":
            has_ret = depth > 0 and not raising[depth]
            close(depth, has_return=has_ret, return_val=arg)
            unwinding = raising.pop()
            frames.pop()
            frame_ids.pop()
            waiting.pop()
            if frames and not unwinding:
                record("resume", frames[-1].f_lineno, value=fmt(arg))
        return local

    def on_call(frame, event, arg):
        nonlocal next_frame_seq
        code = frame.f_code
        if code.co_filename != FILENAME or code.co_name in UNTRACED or (code.co_name, code.co_firstlineno) in class_bodies:
            return None
        tick()
        if frames:
            close(len(frames) - 1)
        frames.append(frame)
        if code.co_name == "<module>":
            frame_ids.append("f0")
        else:
            frame_ids.append(f"f{next_frame_seq}")
            next_frame_seq += 1
        waiting.append(None)
        raising.append(False)
        if code.co_name != "<module>":
            record("call", code.co_firstlineno, name=function_name(code))
        return local

    namespace = {"__name__": "__main__", "__builtins__": builtins}
    saved = sys.stdout, builtins.input
    sys.stdout, builtins.input = capture, no_input
    error, truncated = None, False
    sys.settrace(on_call)
    try:
        exec(compiled, namespace)
    except Stop:
        truncated = True
    except SystemExit:
        pass
    except BaseException as e:
        error = {"name": type(e).__name__, "message": str(e)}
    finally:
        sys.settrace(None)
        sys.stdout, builtins.input = saved
    if events:
        events[-1]["out"] += capture.take()
    return {"events": events, "error": error, "truncated": truncated}


def run_lesson(source, max_events, time_limit):
    try:
        tree = ast.parse(source, FILENAME)
    except SyntaxError as e:
        return json.dumps({"ok": False, "message": f"Line {e.lineno}: {e.msg}"})
    pseudo = build_pseudo(tree, source)
    trace = run_traced(tree, max_events, time_limit)
    return json.dumps({"ok": True, "pseudo": pseudo, "trace": trace}, ensure_ascii=False)

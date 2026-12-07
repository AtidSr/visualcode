// Compares VisualCode's raw Python heap & frame trace (tracer.py on Pyodide)
// against live Python Tutor (pythontutor.com) across 5 snippets.
// Run: node scripts/compare-python-tutor.mjs

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadPyodide } from "pyodide";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const tracerPy = fs.readFileSync(path.join(ROOT, "src/local/python/tracer.py"), "utf8");

const SNIPPETS = [
  {
    name: "1. Bubble sort",
    code: `def bubble_sort(items):
    n = len(items)
    for i in range(n - 1):
        for j in range(n - 1 - i):
            if items[j] > items[j + 1]:
                items[j], items[j + 1] = items[j + 1], items[j]
    return items

data = [5, 2, 4, 1]
res = bubble_sort(data)
`,
  },
  {
    name: "2. Factorial recursion",
    code: `def factorial(n):
    if n <= 1:
        return 1
    return n * factorial(n - 1)

ans = factorial(4)
`,
  },
  {
    name: "3. Aliasing and nested collections",
    code: `a = [1, 2]
b = a
d = {"x": a, "y": (3, 4)}
b.append(9)
s = {10, 20}
`,
  },
  {
    name: "4. Linked list",
    code: `class Node:
    def __init__(self, val, nxt=None):
        self.val = val
        self.next = nxt

n3 = Node(30)
n2 = Node(20, n3)
n1 = Node(10, n2)
curr = n1
while curr is not None:
    curr = curr.next
`,
  },
  {
    name: "5. String and dict frequency counter",
    code: `word = "banana"
counts = {}
for ch in word:
    if ch in counts:
        counts[ch] += 1
    else:
        counts[ch] = 1
`,
  },
];

async function fetchPythonTutor(code) {
  const params = new URLSearchParams({
    user_script: code,
    raw_input_json: "",
    options_json: "{}",
  });
  const res = await fetch(`https://pythontutor.com/web_exec_py3.py?${params.toString()}`, {
    headers: { "User-Agent": "VisualCode-ParityCheck/1.0" },
  });
  if (!res.ok) throw new Error(`Python Tutor HTTP ${res.status}`);
  const data = await res.json();
  return data.trace;
}

/**
 * Converts Python Tutor's pre-execution events into VisualCode's post-step trace alignment:
 * - PT `step_line` at L before executing L corresponds to VC's event at L whose state is captured at PT[i+1].
 * - PT `call` corresponds to VC's `call` (state at PT[i+1] right after entering).
 * - PT `return` of depth > 0 matches the caller's `resume` at PT[i+1] (except top-level `<module>` exit).
 */
function ptToPostSteps(ptTrace) {
  const out = [];
  const callSiteStack = [];
  for (let i = 0; i < ptTrace.length; i++) {
    const cur = ptTrace[i];
    const next = ptTrace[i + 1];
    if (cur.event === "return" && cur.func_name === "<module>") continue;
    if (cur.event === "step_line") {
      if (!next) continue;
      if (next.event === "call") {
        callSiteStack.push(cur.line);
        out.push({ kind: "line", line: cur.line, ptSnapshot: cur, rawEvent: cur });
      } else {
        out.push({ kind: "line", line: cur.line, ptSnapshot: next, rawEvent: cur });
      }
    } else if (cur.event === "call") {
      out.push({ kind: "call", line: cur.line, ptSnapshot: cur, rawEvent: cur });
    } else if (cur.event === "return") {
      const callerLine = callSiteStack.pop() ?? next?.line;
      if (next && cur.func_name !== "<module>") {
        out.push({ kind: "resume", line: callerLine, ptSnapshot: next, rawEvent: cur });
      }
    }
  }
  return out;
}

function ptValueToNorm(v) {
  if (v === null) return { kind: "primitive", type: "none", value: "None" };
  if (typeof v === "boolean") return { kind: "primitive", type: "bool", value: v ? "True" : "False" };
  if (typeof v === "number") {
    return Number.isInteger(v)
      ? { kind: "primitive", type: "int", value: String(v) }
      : { kind: "primitive", type: "float", value: String(v) };
  }
  if (typeof v === "string") return { kind: "primitive", type: "string", value: v };
  if (Array.isArray(v)) {
    if (v[0] === "REF") return { kind: "ref", id: String(v[1]) };
    if (v[0] === "SPECIAL_FLOAT") return { kind: "primitive", type: "float", value: String(v[1]) };
  }
  return { kind: "other", raw: JSON.stringify(v) };
}

function ptFramesFromSnapshot(snap) {
  const frames = [
    {
      name: "<module>",
      isGlobal: true,
      locals: Object.entries(snap.globals).map(([name, val]) => ({ name, value: ptValueToNorm(val) })),
      returnValue: undefined,
    },
  ];
  for (const f of snap.stack_to_render) {
    const locals = [];
    let returnValue;
    for (const [k, v] of Object.entries(f.encoded_locals)) {
      if (k === "__return__") returnValue = ptValueToNorm(v);
      else locals.push({ name: k, value: ptValueToNorm(v) });
    }
    frames.push({
      name: f.func_name,
      isGlobal: false,
      locals,
      returnValue,
    });
  }
  return frames;
}

function compareValues(vcVal, ptVal, vcHeap, ptHeap, vcToPt, ptToVc, ctx, mismatches) {
  if (vcVal.kind !== ptVal.kind) {
    mismatches.push(`${ctx}: kind mismatch vc=${JSON.stringify(vcVal)} vs pt=${JSON.stringify(ptVal)}`);
    return;
  }
  if (vcVal.kind === "primitive") {
    if (vcVal.type !== ptVal.type || vcVal.value !== ptVal.value) {
      mismatches.push(`${ctx}: primitive mismatch vc=${vcVal.type}(${vcVal.value}) vs pt=${ptVal.type}(${ptVal.value})`);
    }
    return;
  }
  // Reference isomorphism across the whole trace (verifies stable IDs & aliasing)
  const vcId = vcVal.id;
  const ptId = ptVal.id;
  const mappedPt = vcToPt.get(vcId);
  const mappedVc = ptToVc.get(ptId);
  if (mappedPt !== undefined && mappedPt !== ptId) {
    mismatches.push(`${ctx}: heap ID drift vc#${vcId} mapped to pt#${mappedPt}, now sees pt#${ptId}`);
    return;
  }
  if (mappedVc !== undefined && mappedVc !== vcId) {
    mismatches.push(`${ctx}: aliasing mismatch pt#${ptId} mapped to vc#${mappedVc}, now sees vc#${vcId}`);
    return;
  }
  vcToPt.set(vcId, ptId);
  ptToVc.set(ptId, vcId);

  const vcObj = vcHeap[vcId];
  const ptObj = ptHeap[ptId];
  if (!vcObj || !ptObj) {
    mismatches.push(`${ctx}: missing heap object vc#${vcId}=${!!vcObj} pt#${ptId}=${!!ptObj}`);
    return;
  }

  const ptTag = ptObj[0];
  if (vcObj.type === "list" && ptTag === "LIST") {
    compareSeq(vcObj.items, ptObj.slice(1).map(ptValueToNorm), vcHeap, ptHeap, vcToPt, ptToVc, `${ctx}->list#${vcId}`, mismatches);
  } else if (vcObj.type === "tuple" && ptTag === "TUPLE") {
    compareSeq(vcObj.items, ptObj.slice(1).map(ptValueToNorm), vcHeap, ptHeap, vcToPt, ptToVc, `${ctx}->tuple#${vcId}`, mismatches);
  } else if (vcObj.type === "set" && ptTag === "SET") {
    const ptItems = ptObj.slice(1).map(ptValueToNorm);
    if (vcObj.items.length !== ptItems.length) {
      mismatches.push(`${ctx}->set#${vcId}: length ${vcObj.items.length} vs ${ptItems.length}`);
    } else {
      const vcPrims = new Set(vcObj.items.map((x) => `${x.type}:${x.value}`));
      const ptPrims = new Set(ptItems.map((x) => `${x.type}:${x.value}`));
      for (const k of ptPrims) {
        if (!vcPrims.has(k)) mismatches.push(`${ctx}->set#${vcId}: missing ${k}`);
      }
    }
  } else if (vcObj.type === "dict" && ptTag === "DICT") {
    const ptEntries = ptObj.slice(1);
    if (vcObj.entries.length !== ptEntries.length) {
      mismatches.push(`${ctx}->dict#${vcId}: size ${vcObj.entries.length} vs ${ptEntries.length}`);
    } else {
      const ptByKey = new Map(ptEntries.map(([k, v]) => [JSON.stringify(ptValueToNorm(k)), ptValueToNorm(v)]));
      for (const entry of vcObj.entries) {
        const kStr = JSON.stringify(entry.key);
        const ptV = ptByKey.get(kStr);
        if (!ptV) mismatches.push(`${ctx}->dict#${vcId}: unexpected key ${kStr}`);
        else compareValues(entry.value, ptV, vcHeap, ptHeap, vcToPt, ptToVc, `${ctx}->dict#${vcId}[${kStr}]`, mismatches);
      }
    }
  } else if (vcObj.type === "instance" && ptTag === "INSTANCE") {
    if (vcObj.className !== ptObj[1]) {
      mismatches.push(`${ctx}->instance#${vcId}: class ${vcObj.className} vs ${ptObj[1]}`);
    }
    const ptFields = new Map(ptObj.slice(2).map(([k, v]) => [k, ptValueToNorm(v)]));
    if (vcObj.fields.length !== ptFields.size) {
      mismatches.push(`${ctx}->instance#${vcId}: field count ${vcObj.fields.length} vs ${ptFields.size}`);
    } else {
      for (const f of vcObj.fields) {
        const ptV = ptFields.get(f.name);
        if (!ptV) mismatches.push(`${ctx}->instance#${vcId}: unexpected field ${f.name}`);
        else compareValues(f.value, ptV, vcHeap, ptHeap, vcToPt, ptToVc, `${ctx}->${vcObj.className}.${f.name}`, mismatches);
      }
    }
  } else if (vcObj.type === "function" && ptTag === "FUNCTION") {
    // Function signature names match up to whitespace/defaults
    const vcFn = vcObj.name.split("(")[0];
    const ptFn = String(ptObj[1]).split("(")[0];
    if (vcFn !== ptFn) mismatches.push(`${ctx}->fn: ${vcFn} vs ${ptFn}`);
  } else if (vcObj.type === "class" && ptTag === "CLASS") {
    if (vcObj.name !== ptObj[1]) mismatches.push(`${ctx}->class: ${vcObj.name} vs ${ptObj[1]}`);
  } else {
    mismatches.push(`${ctx}: type mismatch vc=${vcObj.type} vs pt=${ptTag}`);
  }
}

function compareSeq(vcItems, ptItems, vcHeap, ptHeap, vcToPt, ptToVc, ctx, mismatches) {
  if (vcItems.length !== ptItems.length) {
    mismatches.push(`${ctx}: length ${vcItems.length} vs ${ptItems.length}`);
    return;
  }
  for (let i = 0; i < vcItems.length; i++) {
    compareValues(vcItems[i], ptItems[i], vcHeap, ptHeap, vcToPt, ptToVc, `${ctx}[${i}]`, mismatches);
  }
}

function compareStep(stepIdx, vcEvent, ptStep, vcToPt, ptToVc) {
  const mismatches = [];
  if (vcEvent.kind !== ptStep.kind || vcEvent.loc !== ptStep.line) {
    mismatches.push(`step ${stepIdx}: event mismatch vc=${vcEvent.kind}@${vcEvent.loc} vs pt=${ptStep.kind}@${ptStep.line}`);
    return mismatches;
  }
  const vcState = vcEvent.state;
  if (!vcState) {
    mismatches.push(`step ${stepIdx}: vcEvent missing state`);
    return mismatches;
  }
  const ptFrames = ptFramesFromSnapshot(ptStep.ptSnapshot);
  const ptHeap = ptStep.ptSnapshot.heap;
  if (vcState.frames.length !== ptFrames.length) {
    mismatches.push(`step ${stepIdx} (${vcEvent.kind}@${vcEvent.loc}): frame count ${vcState.frames.length} vs ${ptFrames.length}`);
    return mismatches;
  }
  for (let f = 0; f < vcState.frames.length; f++) {
    const vf = vcState.frames[f];
    const pf = ptFrames[f];
    if (vf.name !== pf.name) {
      mismatches.push(`step ${stepIdx} frame[${f}]: name ${vf.name} vs ${pf.name}`);
    }
    const vcMap = new Map(vf.locals.map((b) => [b.name, b.value]));
    const pfMap = new Map(pf.locals.map((b) => [b.name, b.value]));
    const vcKeys = [...vcMap.keys()].sort();
    const pfKeys = [...pfMap.keys()].sort();
    if (JSON.stringify(vcKeys) !== JSON.stringify(pfKeys)) {
      mismatches.push(`step ${stepIdx} frame ${vf.name}: locals keys ${JSON.stringify(vcKeys)} vs ${JSON.stringify(pfKeys)}`);
    } else {
      for (const k of vcKeys) {
        compareValues(vcMap.get(k), pfMap.get(k), vcState.heap, ptHeap, vcToPt, ptToVc, `step ${stepIdx} ${vf.name}.${k}`, mismatches);
      }
    }
    if ((vf.returnValue !== undefined) !== (pf.returnValue !== undefined)) {
      mismatches.push(`step ${stepIdx} frame ${vf.name}: returnValue presence vc=${!!vf.returnValue} vs pt=${!!pf.returnValue}`);
    } else if (vf.returnValue && pf.returnValue) {
      compareValues(vf.returnValue, pf.returnValue, vcState.heap, ptHeap, vcToPt, ptToVc, `step ${stepIdx} ${vf.name}.__return__`, mismatches);
    }
  }
  return mismatches;
}

const pyodide = await loadPyodide();
pyodide.runPython(tracerPy);
const runLesson = pyodide.globals.get("run_lesson");

let totalMismatches = 0;
const summary = [];

for (const snip of SNIPPETS) {
  const vcRaw = JSON.parse(runLesson(snip.code, 1000, 2));
  if (!vcRaw.ok) throw new Error(`${snip.name} failed in Pyodide: ${vcRaw.message}`);
  const vcEvents = vcRaw.trace.events;
  const ptTrace = await fetchPythonTutor(snip.code);
  const ptSteps = ptToPostSteps(ptTrace);

  const vcToPt = new Map();
  const ptToVc = new Map();
  const allMismatches = [];

  if (vcEvents.length !== ptSteps.length) {
    allMismatches.push(`Step count mismatch: vc=${vcEvents.length} vs pt=${ptSteps.length}`);
  }
  const n = Math.min(vcEvents.length, ptSteps.length);
  for (let i = 0; i < n; i++) {
    allMismatches.push(...compareStep(i, vcEvents[i], ptSteps[i], vcToPt, ptToVc));
  }

  totalMismatches += allMismatches.length;
  summary.push({
    snippet: snip.name,
    vcSteps: vcEvents.length,
    ptSteps: ptSteps.length,
    uniqueObjectsMapped: vcToPt.size,
    mismatches: allMismatches.length,
  });

  if (allMismatches.length > 0) {
    console.log(`\nMismatches in ${snip.name}:`);
    for (const m of allMismatches.slice(0, 20)) console.log("  -", m);
    if (allMismatches.length > 20) console.log(`  ... and ${allMismatches.length - 20} more`);
  }
}

console.table(summary);
if (totalMismatches > 0) {
  console.error(`Total mismatches: ${totalMismatches}`);
  process.exit(1);
}
console.log("All 5 snippets matched Python Tutor at every step with 0 mismatches.");

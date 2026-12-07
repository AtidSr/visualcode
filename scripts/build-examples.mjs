// Regenerates src/examples/*.json by running each algorithm with a tracer,
// so every variable value, heap object graph, counter, and "changed" flag comes from real execution.
// Run: npm run examples
import { writeFileSync } from "node:fs";

const show = (v) => (Array.isArray(v) ? `[${v.join(", ")}]` : String(v));

function encodeRuntime(rawFrames, listType = "list", scalarType = "int") {
  const ids = new WeakMap();
  let nextId = 1;
  const heap = {};

  function idFor(obj) {
    let hid = ids.get(obj);
    if (!hid) {
      hid = String(nextId++);
      ids.set(obj, hid);
    }
    return hid;
  }

  function encode(v) {
    if (v === null) return { kind: "primitive", type: listType === "array" ? "null" : "none", value: listType === "array" ? "null" : "None" };
    if (typeof v === "boolean") return { kind: "primitive", type: "bool", value: String(v) };
    if (typeof v === "number") return { kind: "primitive", type: scalarType, value: String(v) };
    if (typeof v === "string") return { kind: "primitive", type: "string", value: v };
    const hid = idFor(v);
    if (!(hid in heap)) {
      heap[hid] = { id: hid, type: listType, items: v.map(encode) };
    }
    return { kind: "ref", id: hid };
  }

  return {
    frames: rawFrames.map((f) => ({
      id: f.id,
      name: f.name,
      isGlobal: f.isGlobal,
      locals: Object.entries(f.locals).map(([name, val]) => ({ name, value: encode(val) })),
      ...(f.returnValue !== undefined ? { returnValue: encode(f.returnValue) } : {}),
    })),
    heap,
  };
}

function tracer(listType = "list", scalarType = "int") {
  const steps = [];
  const lastSeen = new Map();
  const counts = { steps: 0, comparisons: 0, swaps: 0, calls: 0 };
  const frameIds = new WeakMap();
  let seq = 1;

  function fid(obj) {
    if (obj.isGlobal) return "f0";
    let id = frameIds.get(obj);
    if (!id) {
      id = `f${seq++}`;
      frameIds.set(obj, id);
    }
    return id;
  }

  return {
    steps,
    step(line, explain, vars, frames, { output = null, compare = false, swap = false, call = false, eventKind = "line" } = {}) {
      counts.steps = steps.length + 1;
      if (compare) counts.comparisons += 1;
      if (swap) counts.swaps += 1;
      if (call) counts.calls += 1;
      const now = Object.entries(vars).map(([name, v]) => ({ name, value: show(v) }));
      const runtime = encodeRuntime(
        frames.map((f) => ({ ...f, id: fid(f) })),
        listType,
        scalarType,
      );
      steps.push({
        line,
        explain,
        vars: now.map(({ name, value }) => ({ name, value, changed: lastSeen.get(name) !== value })),
        output,
        state: runtime,
        counters: { ...counts },
        eventKind,
      });
      for (const { name, value } of now) lastSeen.set(name, value);
    },
  };
}

const lines = (rows) => rows.map(([indent, text], i) => ({ id: i + 1, text, indent }));

function bubbleSort() {
  const t = tracer("list", "int");
  const input = [5, 2, 4, 1];
  const items = input;
  const n = items.length;
  const globalFrame = { isGlobal: true, name: "<module>", locals: {} };
  t.step(8, `The program starts at the bottom: it calls bubble_sort with the list ${show(input)}.`, {}, [globalFrame]);
  const fnFrame = { isGlobal: false, name: "bubble_sort", locals: { items } };
  t.step(1, "We jump into the function. Inside, the list is called items.", { items }, [globalFrame, fnFrame], { call: true, eventKind: "call" });
  fnFrame.locals = { items, n };
  t.step(2, `The list has ${n} numbers, so n is ${n}.`, { items, n }, [globalFrame, fnFrame]);
  for (let i = 0; i < n - 1; i++) {
    fnFrame.locals = { items, n, i };
    t.step(
      3,
      i === 0
        ? `Start pass ${i + 1} of ${n - 1}. Each pass carries the biggest unsorted number to the end, like a bubble rising.`
        : `Start pass ${i + 1}. The last ${i} number${i > 1 ? "s are" : " is"} already in place, so this pass can stop earlier.`,
      { items, n, i },
      [globalFrame, fnFrame],
    );
    for (let j = 0; j < n - 1 - i; j++) {
      fnFrame.locals = { items, n, i, j };
      t.step(4, `Look at the neighbors at positions ${j} and ${j + 1}.`, { items, n, i, j }, [globalFrame, fnFrame]);
      const a = items[j];
      const b = items[j + 1];
      if (a > b) {
        t.step(5, `Is ${a} > ${b}? Yes, they are in the wrong order.`, { items, n, i, j }, [globalFrame, fnFrame], { compare: true });
        [items[j], items[j + 1]] = [items[j + 1], items[j]];
        t.step(6, `Swap them. ${a} moves right, ${b} moves left.`, { items, n, i, j }, [globalFrame, fnFrame], { swap: true });
      } else {
        t.step(5, `Is ${a} > ${b}? No, they are already in order, so nothing moves.`, { items, n, i, j }, [globalFrame, fnFrame], { compare: true });
      }
    }
  }
  fnFrame.locals = { items, n };
  fnFrame.returnValue = items;
  t.step(7, "Every pass is done and the list is sorted. Hand it back to the caller.", { items, n }, [globalFrame, fnFrame]);
  globalFrame.locals = { result: items };
  t.step(8, "Back at the bottom, print the sorted list.", { result: items }, [globalFrame], { output: show(items), eventKind: "resume" });
  return {
    language: "Python",
    title: "Bubble sort",
    summary:
      "Sorts a list by repeatedly comparing neighbors and swapping them when they are out of order. Each pass pushes the largest remaining number to the end.",
    pseudocode: lines([
      [0, "FUNCTION bubble_sort(items)"],
      [1, "SET n TO length of items"],
      [1, "FOR i FROM 0 TO n - 2"],
      [2, "FOR j FROM 0 TO n - 2 - i"],
      [3, "IF items[j] > items[j + 1] THEN"],
      [4, "SWAP items[j] AND items[j + 1]"],
      [1, "RETURN items"],
      [0, "PRINT bubble_sort([5, 2, 4, 1])"],
    ]),
    input: `items = ${show(input)}`,
    steps: t.steps,
  };
}

function factorial() {
  const t = tracer("array", "number");
  const frames = [{ isGlobal: true, name: "<global>", locals: {} }];
  const stack = () => frames.slice(1).map((f) => `factorial(${f.locals.n})`).join(" → ");
  t.step(5, "The program starts by calling factorial(4). It needs the answer before it can print.", {}, frames);
  function fact(n) {
    const f = { isGlobal: false, name: "factorial", locals: { n } };
    frames.push(f);
    t.step(
      1,
      frames.length === 2
        ? `Enter factorial with n = ${n}.`
        : `A brand-new call of factorial starts with n = ${n}. The earlier calls wait, paused, on the call stack.`,
      { n, "call stack": stack() },
      frames,
      { call: true, eventKind: "call" },
    );
    if (n <= 1) {
      t.step(2, `Is ${n} <= 1? Yes. This is the base case, the point where the recursion stops.`, { n, "call stack": stack() }, frames, { compare: true });
      f.returnValue = 1;
      t.step(3, `Return 1. No more calls are needed.`, { n, "call stack": stack(), returns: 1 }, frames);
      frames.pop();
      return 1;
    }
    t.step(2, `Is ${n} <= 1? No, so we need factorial(${n - 1}) first.`, { n, "call stack": stack() }, frames, { compare: true });
    const sub = fact(n - 1);
    const result = n * sub;
    f.returnValue = result;
    t.step(
      4,
      `factorial(${n - 1}) came back with ${sub}. Resume the paused call where n = ${n}: ${n} × ${sub} = ${result}.`,
      { n, "call stack": stack(), returns: result },
      frames,
      { eventKind: "resume" },
    );
    frames.pop();
    return result;
  }
  const answer = fact(4);
  frames[0].locals = { result: answer };
  t.step(5, `All the calls have finished. Print the answer, ${answer}.`, { result: answer }, frames, { output: String(answer), eventKind: "resume" });
  return {
    language: "JavaScript",
    title: "Factorial with recursion",
    summary:
      "Computes n! (n × (n-1) × … × 1) by having the function call itself on a smaller number until it reaches 1, then multiplying the answers on the way back.",
    pseudocode: lines([
      [0, "FUNCTION factorial(n)"],
      [1, "IF n <= 1 THEN"],
      [2, "RETURN 1"],
      [1, "RETURN n × factorial(n - 1)"],
      [0, "PRINT factorial(4)"],
    ]),
    input: "n = 4",
    steps: t.steps,
  };
}

function binarySearch() {
  const t = tracer("array", "int");
  const nums = [2, 5, 8, 12, 16, 23, 38, 56, 72, 91];
  const target = 23;
  const mainFrame = { isGlobal: true, name: "main", locals: { nums } };
  t.step(13, "Create a sorted array of 10 numbers. Binary search only works on sorted data.", { nums }, [mainFrame]);
  t.step(14, `Call binarySearch to find where ${target} lives in the array.`, { nums }, [mainFrame]);
  const arr = nums;
  const fnFrame = { isGlobal: false, name: "binarySearch", locals: { arr, target } };
  t.step(1, `Inside the function, the array is called arr and we are looking for ${target}.`, { arr, target }, [mainFrame, fnFrame], { call: true, eventKind: "call" });
  let low = 0;
  fnFrame.locals = { arr, target, low };
  t.step(2, "low marks the left edge of the part we still need to search.", { arr, target, low }, [mainFrame, fnFrame]);
  let high = arr.length - 1;
  fnFrame.locals = { arr, target, low, high };
  t.step(3, `high marks the right edge: the last index, ${high}.`, { arr, target, low, high }, [mainFrame, fnFrame]);
  let found = -1;
  while (low <= high) {
    t.step(4, `low (${low}) <= high (${high}), so there is still a range to search.`, { arr, target, low, high }, [mainFrame, fnFrame], { compare: true });
    const mid = Math.floor((low + high) / 2);
    fnFrame.locals = { arr, target, low, high, mid };
    const half = (low + high) % 2 ? `${(low + high) / 2}, rounded down to ${mid}` : `${mid}`;
    t.step(5, `Pick the middle index: (${low} + ${high}) / 2 = ${half}. arr[${mid}] is ${arr[mid]}.`, { arr, target, low, high, mid }, [mainFrame, fnFrame]);
    if (arr[mid] === target) {
      t.step(6, `Is arr[${mid}] (${arr[mid]}) equal to ${target}? Yes, found it!`, { arr, target, low, high, mid }, [mainFrame, fnFrame], { compare: true });
      fnFrame.returnValue = mid;
      t.step(7, `Return index ${mid} to the caller.`, { arr, target, low, high, mid }, [mainFrame, fnFrame]);
      found = mid;
      break;
    }
    t.step(6, `Is arr[${mid}] (${arr[mid]}) equal to ${target}? No.`, { arr, target, low, high, mid }, [mainFrame, fnFrame], { compare: true });
    if (arr[mid] < target) {
      t.step(8, `${arr[mid]} < ${target}, so the target must be to the right of mid.`, { arr, target, low, high, mid }, [mainFrame, fnFrame], { compare: true });
      low = mid + 1;
      fnFrame.locals = { arr, target, low, high, mid };
      t.step(9, `Throw away the left half: low becomes ${low}.`, { arr, target, low, high, mid }, [mainFrame, fnFrame]);
    } else {
      t.step(8, `${arr[mid]} < ${target}? No, ${arr[mid]} is bigger.`, { arr, target, low, high, mid }, [mainFrame, fnFrame], { compare: true });
      t.step(10, `So the target must be to the left of mid.`, { arr, target, low, high, mid }, [mainFrame, fnFrame]);
      high = mid - 1;
      fnFrame.locals = { arr, target, low, high, mid };
      t.step(11, `Throw away the right half: high becomes ${high}.`, { arr, target, low, high, mid }, [mainFrame, fnFrame]);
    }
  }
  mainFrame.locals = { nums, result: found };
  t.step(14, `Back in main, print the index binarySearch returned: ${found}.`, { nums, result: found }, [mainFrame], { output: String(found), eventKind: "resume" });
  return {
    language: "Java",
    title: "Binary search",
    summary:
      "Finds a number in a sorted array by checking the middle and throwing away the half that cannot contain it. It takes only a few guesses even for big arrays.",
    pseudocode: lines([
      [0, "FUNCTION binarySearch(arr, target)"],
      [1, "SET low TO 0"],
      [1, "SET high TO length of arr - 1"],
      [1, "WHILE low <= high"],
      [2, "SET mid TO (low + high) / 2, rounded down"],
      [2, "IF arr[mid] = target THEN"],
      [3, "RETURN mid"],
      [2, "ELSE IF arr[mid] < target THEN"],
      [3, "SET low TO mid + 1"],
      [2, "ELSE"],
      [3, "SET high TO mid - 1"],
      [1, "RETURN -1"],
      [0, "SET nums TO [2, 5, 8, 12, 16, 23, 38, 56, 72, 91]"],
      [0, "PRINT binarySearch(nums, 23)"],
    ]),
    input: "nums = [2, 5, 8, 12, 16, 23, 38, 56, 72, 91], target = 23",
    steps: t.steps,
  };
}

const out = new URL("../src/examples/", import.meta.url);
for (const [file, lesson] of [
  ["bubble-sort.python.json", bubbleSort()],
  ["factorial.javascript.json", factorial()],
  ["binary-search.java.json", binarySearch()],
]) {
  writeFileSync(new URL(file, out), JSON.stringify(lesson, null, 2) + "\n");
  console.log(`${file}: ${lesson.steps.length} steps`);
}

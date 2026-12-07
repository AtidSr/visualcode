import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (event: { data?: unknown; message?: string; preventDefault(): void }) => void;

/** Stands in for the browser Worker: tests decide when (and whether) it replies. */
class FakeWorker {
  static all: FakeWorker[] = [];
  readonly url: string;
  posted: unknown[] = [];
  terminated = false;
  onmessage: Listener | null = null;
  onerror: Listener | null = null;
  onmessageerror: Listener | null = null;
  private listeners = { message: new Set<Listener>(), error: new Set<Listener>() };

  constructor(url: URL) {
    this.url = String(url);
    FakeWorker.all.push(this);
  }
  addEventListener(type: "message" | "error", listener: Listener) {
    this.listeners[type].add(listener);
  }
  removeEventListener(type: "message" | "error", listener: Listener) {
    this.listeners[type].delete(listener);
  }
  postMessage(data: unknown) {
    this.posted.push(data);
  }
  terminate() {
    this.terminated = true;
  }
  reply(data: unknown) {
    if (this.terminated) return;
    const event = { data, preventDefault() {} };
    this.onmessage?.(event);
    for (const listener of this.listeners.message) listener(event);
  }
  crash(message: string) {
    const event = { message, preventDefault() {} };
    this.onerror?.(event);
    for (const listener of this.listeners.error) listener(event);
  }
}

async function loadRun() {
  vi.resetModules();
  return import("./run");
}

function lastWorker(): FakeWorker {
  const worker = FakeWorker.all.at(-1);
  if (!worker) throw new Error("no worker was started");
  return worker;
}

/** The id of the newest Python request posted to `worker`. */
function lastRequestId(worker: FakeWorker): number {
  return (worker.posted.at(-1) as { id: number }).id;
}

const flush = () => new Promise((resolve) => queueMicrotask(() => resolve(undefined)));

beforeEach(() => {
  FakeWorker.all = [];
  vi.stubGlobal("Worker", FakeWorker);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("runLocally (Python worker lifecycle)", () => {
  it("ends every waiting run when a stuck run kills the shared worker", async () => {
    const { runLocally } = await loadRun();
    const first = runLocally("Python", "while True: pass", () => {});
    const second = runLocally("Python", "print(1)", () => {});
    const worker = lastWorker();
    expect(FakeWorker.all).toHaveLength(1);
    worker.reply({ id: (worker.posted[0] as { id: number }).id, type: "loaded" });

    await vi.advanceTimersByTimeAsync(8_000);

    await expect(first).resolves.toMatchObject({ kind: "error", message: expect.stringContaining("8 seconds") });
    await expect(second).resolves.toMatchObject({ kind: "error", message: expect.stringContaining("restarted") });
    expect(worker.terminated).toBe(true);
  });

  it("starts a fresh worker for the next run after one was killed", async () => {
    const { runLocally } = await loadRun();
    const stuck = runLocally("Python", "while True: pass", () => {});
    const firstWorker = lastWorker();
    firstWorker.reply({ id: lastRequestId(firstWorker), type: "loaded" });
    await vi.advanceTimersByTimeAsync(8_000);
    await stuck;

    void runLocally("Python", "print(1)", () => {});
    expect(FakeWorker.all).toHaveLength(2);
    expect(lastWorker()).not.toBe(firstWorker);
  });

  it("reports a malformed reply right away instead of timing out", async () => {
    const { runLocally } = await loadRun();
    const run = runLocally("Python", "print(1)", () => {});
    const worker = lastWorker();
    const id = lastRequestId(worker);
    worker.reply({ id, type: "loaded" });
    worker.reply({ id, type: "result", json: "{not json" });

    await expect(run).resolves.toEqual({ kind: "error", message: "Python sent back something unexpected. Please try again." });
    expect(worker.terminated).toBe(false);
  });

  it("keeps one worker across successful runs", async () => {
    const { runLocally } = await loadRun();
    for (let i = 0; i < 2; i++) {
      const run = runLocally("Python", "print(1)", () => {});
      const worker = lastWorker();
      const id = lastRequestId(worker);
      worker.reply({ id, type: "failed", message: "boom" });
      await expect(run).resolves.toEqual({ kind: "error", message: "boom" });
    }
    expect(FakeWorker.all).toHaveLength(1);
  });

  it("ends waiting runs when the worker itself crashes", async () => {
    const { runLocally } = await loadRun();
    const run = runLocally("Python", "print(1)", () => {});
    lastWorker().crash("chunk failed to load");
    await expect(run).resolves.toMatchObject({ kind: "error", message: expect.stringContaining("chunk failed to load") });
  });
});

describe("runLocally (JavaScript worker)", () => {
  it("reports a worker crash right away instead of the infinite-loop message", async () => {
    const { runLocally } = await loadRun();
    const run = runLocally("JavaScript", "let x = 1;", () => {});
    await flush();
    lastWorker().crash("internal error");

    await expect(run).resolves.toMatchObject({ kind: "error", message: expect.stringContaining("internal error") });
    expect(lastWorker().terminated).toBe(true);
  });

  it("still reports the timeout when the worker never answers", async () => {
    const { runLocally } = await loadRun();
    const run = runLocally("JavaScript", "while (true) {}", () => {});
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(run).resolves.toMatchObject({ kind: "error", message: expect.stringContaining("8 seconds") });
  });
});

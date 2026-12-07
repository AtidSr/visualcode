import { describe, expect, it } from "vitest";
import { initialPlayback, playback, type Playback } from "./playback";

const run = (state: Playback, ...actions: Parameters<typeof playback>[1][]) =>
  actions.reduce((s, a) => playback(s, a, 5), state);

describe("playback", () => {
  it("steps forward and back within bounds", () => {
    expect(run(initialPlayback, { type: "next" }, { type: "next" })).toEqual({ status: "idle", step: 2 });
    expect(run(initialPlayback, { type: "prev" })).toEqual({ status: "idle", step: 0 });
    expect(run({ status: "idle", step: 4 }, { type: "next" })).toEqual({ status: "idle", step: 4 });
  });

  it("clamps seek to the trace", () => {
    expect(run(initialPlayback, { type: "seek", step: 3 }).step).toBe(3);
    expect(run(initialPlayback, { type: "seek", step: 99 }).step).toBe(4);
    expect(run(initialPlayback, { type: "seek", step: -2 }).step).toBe(0);
  });

  it("plays tick by tick and stops on the last step", () => {
    let s = run(initialPlayback, { type: "toggle" });
    expect(s).toEqual({ status: "playing", step: 0 });
    s = run(s, { type: "tick" }, { type: "tick" }, { type: "tick" });
    expect(s).toEqual({ status: "playing", step: 3 });
    s = run(s, { type: "tick" });
    expect(s).toEqual({ status: "idle", step: 4 });
    expect(run(s, { type: "tick" })).toEqual({ status: "idle", step: 4 });
  });

  it("ignores ticks while paused", () => {
    expect(run({ status: "idle", step: 2 }, { type: "tick" })).toEqual({ status: "idle", step: 2 });
  });

  it("pauses on manual navigation", () => {
    const playing: Playback = { status: "playing", step: 1 };
    expect(run(playing, { type: "next" })).toEqual({ status: "idle", step: 2 });
    expect(run(playing, { type: "seek", step: 0 })).toEqual({ status: "idle", step: 0 });
    expect(run(playing, { type: "toggle" })).toEqual({ status: "idle", step: 1 });
  });

  it("replays from the start when play is pressed at the end", () => {
    expect(run({ status: "idle", step: 4 }, { type: "toggle" })).toEqual({ status: "playing", step: 0 });
  });

  it("reset returns to a paused first step", () => {
    expect(run({ status: "playing", step: 3 }, { type: "reset" })).toEqual({ status: "idle", step: 0 });
  });
});

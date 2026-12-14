export type Playback = { status: "idle" | "playing"; step: number };

export type PlaybackAction =
  | { type: "next" }
  | { type: "prev" }
  | { type: "seek"; step: number }
  | { type: "playFrom"; step: number }
  | { type: "toggle" }
  | { type: "reset" }
  | { type: "tick" };

export const initialPlayback: Playback = { status: "idle", step: 0 };

export function playback(state: Playback, action: PlaybackAction, stepCount: number): Playback {
  const last = Math.max(stepCount - 1, 0);
  const clamp = (step: number) => Math.min(Math.max(step, 0), last);
  switch (action.type) {
    case "next":
      return { status: "idle", step: clamp(state.step + 1) };
    case "prev":
      return { status: "idle", step: clamp(state.step - 1) };
    case "seek":
      return { status: "idle", step: clamp(action.step) };
    case "playFrom": {
      const step = clamp(action.step);
      return { status: step >= last ? "idle" : "playing", step };
    }
    case "reset":
      return initialPlayback;
    case "toggle":
      if (state.status === "playing") return { status: "idle", step: state.step };
      return { status: "playing", step: state.step >= last ? 0 : state.step };
    case "tick": {
      if (state.status !== "playing") return state;
      const step = clamp(state.step + 1);
      return { status: step >= last ? "idle" : "playing", step };
    }
  }
}

export function nextStepForLine(steps: readonly { line: number }[], line: number, from: number): number | undefined {
  const after = steps.findIndex((s, i) => i > from && s.line === line);
  if (after !== -1) return after;
  const first = steps.findIndex((s) => s.line === line);
  return first === -1 ? undefined : first;
}

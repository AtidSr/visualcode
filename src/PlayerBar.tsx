import { useEffect, useReducer, useState, type CSSProperties, type ReactNode } from "react";
import { initialPlayback, playback, type PlaybackAction } from "./playback";

export const PLAYBACK_SPEEDS = [0.5, 1, 2, 4] as const;
export type PlaybackSpeed = (typeof PLAYBACK_SPEEDS)[number];

export interface PlayerBarLabels {
  toolbar?: string;
  reset?: string;
  prev?: string;
  play?: string;
  pause?: string;
  next?: string;
  stepSlider?: string;
  speedSelect?: string;
}

export function usePlaybackController(options: {
  count: number;
  isActive: boolean;
  stepDelayMs?: number;
  ignoreKeyTargetSelector?: string;
  resetKey?: string;
}) {
  const {
    count,
    isActive,
    stepDelayMs = 1600,
    ignoreKeyTargetSelector = "textarea, input, select",
    resetKey,
  } = options;

  const [state, dispatch] = useReducer(
    (s: typeof initialPlayback, a: PlaybackAction) => playback(s, a, count),
    initialPlayback,
  );
  const [speed, setSpeed] = useState<PlaybackSpeed>(1);

  useEffect(() => {
    if (resetKey !== undefined) {
      dispatch({ type: "reset" });
    }
  }, [resetKey]);

  useEffect(() => {
    if (!isActive || state.status !== "playing" || count === 0) return;
    const id = setTimeout(() => dispatch({ type: "tick" }), stepDelayMs / speed);
    return () => clearTimeout(id);
  }, [isActive, state.status, state.step, speed, count, stepDelayMs]);

  useEffect(() => {
    if (!isActive || count === 0) return;
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      if (target?.closest(ignoreKeyTargetSelector)) return;
      const action = (
        {
          ArrowRight: { type: "next" },
          ArrowLeft: { type: "prev" },
          " ": { type: "toggle" },
        } as const
      )[event.key as "ArrowRight" | "ArrowLeft" | " "];
      if (!action) return;
      event.preventDefault();
      dispatch(action);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isActive, count, ignoreKeyTargetSelector]);

  return {
    step: count > 0 ? Math.min(state.step, count - 1) : 0,
    playing: state.status === "playing",
    speed,
    setSpeed,
    dispatch,
  };
}

export function PlayerBar(props: {
  step: number;
  count: number;
  playing: boolean;
  speed: PlaybackSpeed;
  onSpeed: (speed: PlaybackSpeed) => void;
  dispatch: (action: PlaybackAction) => void;
  className?: string;
  counterDataAttr?: boolean;
  labels?: PlayerBarLabels;
}) {
  const { step, count, playing, speed, onSpeed, dispatch, className, counterDataAttr, labels } = props;
  const last = count - 1;
  return (
    <div
      className={className ? `player ${className}` : "player"}
      role="toolbar"
      aria-label={labels?.toolbar ?? "Playback"}
    >
      <IconButton
        label={labels?.reset ?? "Reset"}
        onClick={() => dispatch({ type: "reset" })}
        disabled={step === 0 && !playing}
      >
        <path d="M4 12a8 8 0 1 0 2.3-5.6M4 4v4.5h4.5" />
      </IconButton>
      <IconButton
        label={labels?.prev ?? "Previous step (←)"}
        onClick={() => dispatch({ type: "prev" })}
        disabled={step === 0}
      >
        <path d="M6 5v14M19 5l-9 7 9 7z" />
      </IconButton>
      <button
        type="button"
        className="play"
        aria-label={playing ? (labels?.pause ?? "Pause (space)") : (labels?.play ?? "Play (space)")}
        onClick={() => dispatch({ type: "toggle" })}
      >
        <svg viewBox="0 0 24 24" aria-hidden>
          {playing ? <path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" /> : <path d="M7 4.5v15l12.5-7.5z" />}
        </svg>
      </button>
      <IconButton
        label={labels?.next ?? "Next step (→)"}
        onClick={() => dispatch({ type: "next" })}
        disabled={step === last}
      >
        <path d="M18 5v14M5 5l9 7-9 7z" />
      </IconButton>
      <input
        className="scrubber"
        type="range"
        min={0}
        max={last}
        value={step}
        onChange={(e) => dispatch({ type: "seek", step: Number(e.target.value) })}
        aria-label={labels?.stepSlider ?? "Step"}
        style={{ "--progress": `${last ? (step / last) * 100 : 100}%` } as CSSProperties}
      />
      <span className="counter" {...(counterDataAttr ? { "data-journey-counter": "" } : {})}>
        {step + 1} / {count}
      </span>
      <select
        className="speed"
        value={speed}
        onChange={(e) => onSpeed(Number(e.target.value) as PlaybackSpeed)}
        aria-label={labels?.speedSelect ?? "Playback speed"}
      >
        {PLAYBACK_SPEEDS.map((s) => (
          <option key={s} value={s}>
            {s}×
          </option>
        ))}
      </select>
    </div>
  );
}

function IconButton({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button type="button" className="icon" aria-label={label} title={label} onClick={onClick} disabled={disabled}>
      <svg viewBox="0 0 24 24" aria-hidden>
        {children}
      </svg>
    </button>
  );
}

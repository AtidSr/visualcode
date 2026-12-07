import { useEffect, useReducer, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { Lesson, Step } from "./lesson";
import { initialPlayback, playback, type PlaybackAction } from "./playback";
import { SceneView } from "./scene/SceneView";

const SPEEDS = [0.5, 1, 2, 4] as const;
const BASE_DELAY_MS = 1600;

export function LessonView({ lesson }: { lesson: Lesson }) {
  const count = lesson.steps.length;
  const [state, dispatch] = useReducer(
    (s: typeof initialPlayback, a: PlaybackAction) => playback(s, a, count),
    initialPlayback,
  );
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(1);
  const current = lesson.steps[state.step];
  const previous = lesson.steps[state.step - 1];

  useEffect(() => {
    if (state.status !== "playing") return;
    const id = setTimeout(() => dispatch({ type: "tick" }), BASE_DELAY_MS / speed);
    return () => clearTimeout(id);
  }, [state, speed]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement;
      if (target.closest("textarea, input, select")) return;
      const action = ({ ArrowRight: { type: "next" }, ArrowLeft: { type: "prev" }, " ": { type: "toggle" } } as const)[
        event.key as "ArrowRight" | "ArrowLeft" | " "
      ];
      if (!action) return;
      event.preventDefault();
      dispatch(action);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (!current) {
    return (
      <div className="card notice">
        <h2>{lesson.title}</h2>
        <p>{lesson.summary}</p>
        <p className="hint">Claude didn't produce any steps to play for this code.</p>
      </div>
    );
  }

  return (
    <div className="lesson">
      <div className="card intro">
        <h1>{lesson.title}</h1>
        <p className="lede">{lesson.summary}</p>
        {lesson.input && (
          <p className="input-note">
            <span className="label">Example input</span>
            <code>{lesson.input}</code>
          </p>
        )}
      </div>

      <div className="card step-card">
        <div className="step-label">
          Step {state.step + 1} <span className="muted">of {count}</span>
          <span className="line-ref">line {current.line}</span>
        </div>
        <p key={state.step} className="explain">{current.explain}</p>
        <PlayerBar
          step={state.step}
          count={count}
          playing={state.status === "playing"}
          speed={speed}
          onSpeed={setSpeed}
          dispatch={dispatch}
        />
      </div>

      {current.state && <SceneView lesson={lesson} stepIndex={state.step} speed={speed} />}

      <div className="panels">
        <Pseudocode lesson={lesson} line={current.line} />
        <div className="side">
          <Variables step={current} previous={previous} stepIndex={state.step} />
          <Output steps={lesson.steps} upTo={state.step} />
        </div>
      </div>
    </div>
  );
}

function PlayerBar(props: {
  step: number;
  count: number;
  playing: boolean;
  speed: number;
  onSpeed: (speed: (typeof SPEEDS)[number]) => void;
  dispatch: (action: PlaybackAction) => void;
}) {
  const { step, count, playing, speed, onSpeed, dispatch } = props;
  const last = count - 1;
  return (
    <div className="player" role="toolbar" aria-label="Playback">
      <IconButton label="Reset" onClick={() => dispatch({ type: "reset" })} disabled={step === 0 && !playing}>
        <path d="M4 12a8 8 0 1 0 2.3-5.6M4 4v4.5h4.5" />
      </IconButton>
      <IconButton label="Previous step (←)" onClick={() => dispatch({ type: "prev" })} disabled={step === 0}>
        <path d="M6 5v14M19 5l-9 7 9 7z" />
      </IconButton>
      <button className="play" aria-label={playing ? "Pause (space)" : "Play (space)"} onClick={() => dispatch({ type: "toggle" })}>
        <svg viewBox="0 0 24 24" aria-hidden>
          {playing ? <path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" /> : <path d="M7 4.5v15l12.5-7.5z" />}
        </svg>
      </button>
      <IconButton label="Next step (→)" onClick={() => dispatch({ type: "next" })} disabled={step === last}>
        <path d="M18 5v14M5 5l9 7-9 7z" />
      </IconButton>
      <input
        className="scrubber"
        type="range"
        min={0}
        max={last}
        value={step}
        onChange={(e) => dispatch({ type: "seek", step: Number(e.target.value) })}
        aria-label="Step"
        style={{ "--progress": `${last ? (step / last) * 100 : 100}%` } as CSSProperties}
      />
      <span className="counter">
        {step + 1} / {count}
      </span>
      <select
        className="speed"
        value={speed}
        onChange={(e) => onSpeed(Number(e.target.value) as (typeof SPEEDS)[number])}
        aria-label="Playback speed"
      >
        {SPEEDS.map((s) => (
          <option key={s} value={s}>
            {s}×
          </option>
        ))}
      </select>
    </div>
  );
}

function IconButton({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled?: boolean; children: ReactNode }) {
  return (
    <button className="icon" aria-label={label} title={label} onClick={onClick} disabled={disabled}>
      <svg viewBox="0 0 24 24" aria-hidden>
        {children}
      </svg>
    </button>
  );
}

const KEYWORDS = /\b(FUNCTION|CLASS|SET|TO|IF|THEN|ELSE|FOR|EACH|FROM|DOWN|STEP|IN|WHILE|DO|LOOP|FOREVER|RETURN|PRINT|CALL|SWAP|AND|OR|NOT|END|REPEAT|UNTIL|BREAK|CONTINUE|INPUT|OUTPUT|TRY|CATCH|EXCEPT|FINALLY|THROW|RAISE|IMPORT|CHECK|CASE|DEFAULT)\b/;

function highlight(text: string) {
  return text.split(KEYWORDS).map((part, i) => (i % 2 === 1 ? <b key={i}>{part}</b> : part));
}

function Pseudocode({ lesson, line }: { lesson: Lesson; line: number }) {
  const scroller = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const box = scroller.current;
    const active = box?.querySelector<HTMLElement>(".active");
    if (!box || !active) return;
    box.scrollTo({ top: active.offsetTop - box.clientHeight / 2 + active.clientHeight / 2, behavior: "smooth" });
  }, [line]);

  return (
    <section className="card panel code-panel" aria-label="Pseudocode">
      <h2>Pseudocode</h2>
      <ol className="pseudo" ref={scroller}>
        {lesson.pseudocode.map((row) => (
          <li key={row.id} className={row.id === line ? "active" : undefined} aria-current={row.id === line ? "step" : undefined}>
            <span className="ln">{row.id}</span>
            <span className="txt" style={{ paddingLeft: `${row.indent * 1.5}rem` }}>
              {highlight(row.text)}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function Variables({ step, previous, stepIndex }: { step: Step; previous: Step | undefined; stepIndex: number }) {
  const before = new Map(previous?.vars.map((v) => [v.name, v.value]));
  return (
    <section className="card panel" aria-label="Variables">
      <h2>Variables</h2>
      {step.vars.length === 0 ? (
        <p className="placeholder">No variables yet.</p>
      ) : (
        <table className="vars">
          <tbody>
            {step.vars.map((v) => {
              const old = before.get(v.name);
              return (
                <tr key={v.changed ? `${v.name}@${stepIndex}` : v.name} className={v.changed ? "changed" : undefined}>
                  <th scope="row">{v.name}</th>
                  <td>
                    {v.changed && old !== undefined && old !== v.value && old.length <= 24 && <s className="old">{old}</s>}
                    <code>{v.value}</code>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}

function Output({ steps, upTo }: { steps: Step[]; upTo: number }) {
  const lines = steps.slice(0, upTo + 1).flatMap((s, i) => (s.output === null ? [] : [{ text: s.output, fresh: i === upTo, at: i }]));
  return (
    <section className="card panel" aria-label="Output">
      <h2>Output</h2>
      <pre className="console">
        {lines.length === 0 ? (
          <span className="placeholder">Nothing printed yet.</span>
        ) : (
          lines.map((l) => (
            <div key={l.at} className={l.fresh ? "fresh" : undefined}>
              <span className="prompt">›</span> {l.text}
            </div>
          ))
        )}
      </pre>
    </section>
  );
}

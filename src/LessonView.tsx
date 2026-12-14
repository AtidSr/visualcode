import { useEffect, useId, useMemo, useRef } from "react";
import type { Lesson, Step } from "./lesson";
import { PlayerBar, usePlaybackController } from "./PlayerBar";
import { nextStepForLine } from "./playback";
import { SceneView } from "./scene/SceneView";

export function LessonView({ lesson, isActive = true }: { lesson: Lesson; isActive?: boolean }) {
  const count = lesson.steps.length;
  const { step, playing, speed, setSpeed, dispatch } = usePlaybackController({ count, isActive });
  const current = lesson.steps[step];
  const previous = lesson.steps[step - 1];
  const stepCard = useRef<HTMLElement>(null);
  const runnable = useMemo(() => new Set(lesson.steps.map((s) => s.line)), [lesson.steps]);

  function playFromLine(line: number) {
    const target = nextStepForLine(lesson.steps, line, step);
    if (target === undefined) return;
    dispatch({ type: "playFrom", step: target });
    stepCard.current?.scrollIntoView({ block: "start", behavior: scrollBehavior() });
  }

  if (!current) {
    return (
      <div className="card notice">
        <h2>{lesson.title}</h2>
        <p>{lesson.summary}</p>
        <p className="hint">Claude didn't produce any steps to play for this code.</p>
      </div>
    );
  }

  const hasScene = current.state !== undefined;
  const lineText = lesson.pseudocode.find((row) => row.id === current.line)?.text.trim();
  const last = count - 1;

  return (
    <div className="lesson">
      <div className="card lesson-main">
        <header className="lesson-head">
          <div className="lesson-title">
            <h1>{lesson.title}</h1>
            <p className="lede">{lesson.summary}</p>
            {lesson.input && (
              <p className="input-note">
                <span className="kicker">Example input</span>
                <code>{lesson.input}</code>
              </p>
            )}
          </div>
          <div className="crumb">
            <span className="crumb-top">
              <span className="crumb-badge">{languageCode(lesson.language)}</span>
              {lesson.language}
            </span>
            <span className="kicker">
              Step {step + 1} of {count}
            </span>
          </div>
        </header>

        {hasScene ? (
          <SceneView lesson={lesson} stepIndex={step} speed={speed} />
        ) : (
          <Pseudocode lesson={lesson} line={current.line} runnable={runnable} onPick={playFromLine} />
        )}

        <section className="stepper" aria-label="In this lesson">
          <div className="stepper-head">
            <span className="kicker">In this lesson</span>
            <span className="stepper-count">
              Step {step + 1} of {count}
            </span>
          </div>
          <StepTrack steps={lesson.steps} step={step} onSeek={(i) => dispatch({ type: "seek", step: i })} />
          <PlayerBar step={step} count={count} playing={playing} speed={speed} onSpeed={setSpeed} dispatch={dispatch} />
        </section>
      </div>

      <aside className="lesson-side">
        <section className="card step-card" ref={stepCard}>
          <div className="step-card-head">
            <span className="kicker">
              Step {step + 1} / {count} · line {current.line}
            </span>
            <span className="tag">{EVENT_TAGS[current.eventKind ?? "line"]}</span>
          </div>
          {lineText && <h2 className="step-title">{lineText}</h2>}
          <p key={step} className="explain">{current.explain}</p>
          <div className="step-nav">
            <button type="button" className="secondary" onClick={() => dispatch({ type: "prev" })} disabled={step === 0}>
              <span aria-hidden>←</span> Back
            </button>
            <button type="button" className="primary" onClick={() => dispatch({ type: "next" })} disabled={step === last}>
              {step === last ? "Last step" : "Next step"} <span aria-hidden>→</span>
            </button>
          </div>
        </section>

        {hasScene && <Pseudocode lesson={lesson} line={current.line} runnable={runnable} onPick={playFromLine} />}
        {hasScene && <Counters steps={lesson.steps} stepIndex={step} />}
        <Variables step={current} previous={previous} stepIndex={step} />
        <Output steps={lesson.steps} upTo={step} />
      </aside>
    </div>
  );
}

const EVENT_TAGS: Record<NonNullable<Step["eventKind"]>, string> = { line: "Line", call: "Call", resume: "Return" };

const LANGUAGE_CODES: Record<string, string> = { javascript: "JS", typescript: "TS", python: "PY" };

function languageCode(language: string): string {
  return LANGUAGE_CODES[language.toLowerCase()] ?? language.slice(0, 4).toUpperCase();
}

const TRACK_SIZE = 5;

/** A window of numbered steps around the current one, like a lesson stepper. */
function StepTrack({ steps, step, onSeek }: { steps: Step[]; step: number; onSeek: (index: number) => void }) {
  const first = Math.max(0, Math.min(step - Math.floor(TRACK_SIZE / 2), steps.length - TRACK_SIZE));
  const shown = steps.slice(first, first + TRACK_SIZE);
  return (
    <ol className="stepper-track">
      {shown.map((s, offset) => {
        const index = first + offset;
        return (
          <li key={index} className={index < step ? "is-done" : undefined}>
            <button
              type="button"
              className="stepper-dot"
              aria-label={`Go to step ${index + 1}`}
              aria-current={index === step ? "step" : undefined}
              onClick={() => onSeek(index)}
            >
              <span className="stepper-num">{index + 1}</span>
              <span className="stepper-label">{s.eventKind === "call" ? "call" : s.eventKind === "resume" ? "return" : `line ${s.line}`}</span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

const COUNTERS = [
  { key: "comparisons", label: "Comparisons" },
  { key: "swaps", label: "Swaps" },
  { key: "calls", label: "Calls" },
] as const;

function Counters({ steps, stepIndex }: { steps: Step[]; stepIndex: number }) {
  const zero = { steps: stepIndex + 1, comparisons: 0, swaps: 0, calls: 0 };
  const counters = steps[stepIndex]?.counters ?? zero;
  const before = steps[stepIndex - 1]?.counters;
  const rows = [
    { key: "steps", label: "Steps", value: counters.steps, total: steps.length, bumped: false },
    ...COUNTERS.map(({ key, label }) => ({
      key,
      label,
      value: counters[key],
      total: Math.max(...steps.map((s) => s.counters?.[key] ?? 0)),
      bumped: before !== undefined && counters[key] > before[key],
    })),
  ];
  return (
    <section className="card panel stats">
      <PanelTitle icon="M4 20V11M10 20V5M16 20v-6M21 20H3">Counters</PanelTitle>
      <div className="stat-rows" role="status" aria-label="Execution counters">
        {rows.map((r) => (
          <div key={r.key} className={`stat-row${r.bumped ? " bumped" : ""}`} data-counter={r.key}>
            <span className="stat-label">
              {r.label} <span className="stat-sub">of {r.total}</span>
            </span>
            <span className="stat-bar" aria-hidden>
              <span style={{ width: `${r.total ? Math.min(100, (r.value / r.total) * 100) : 0}%` }} />
            </span>
            <span className="stat-badge">{r.value}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

const KEYWORDS = /\b(FUNCTION|CLASS|SET|TO|IF|THEN|ELSE|FOR|EACH|FROM|DOWN|STEP|IN|WHILE|DO|LOOP|FOREVER|RETURN|PRINT|CALL|SWAP|AND|OR|NOT|END|REPEAT|UNTIL|BREAK|CONTINUE|INPUT|OUTPUT|TRY|CATCH|EXCEPT|FINALLY|THROW|RAISE|IMPORT|CHECK|CASE|DEFAULT)\b/;

function scrollBehavior(): ScrollBehavior {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
}

function highlight(text: string) {
  return text.split(KEYWORDS).map((part, i) => (i % 2 === 1 ? <b key={i}>{part}</b> : part));
}

function PanelTitle({ icon, children }: { icon: string; children: string }) {
  return (
    <h2 className="panel-title">
      <svg viewBox="0 0 24 24" aria-hidden className="panel-icon">
        <path d={icon} />
      </svg>
      {children}
    </h2>
  );
}

function Pseudocode({
  lesson,
  line,
  runnable,
  onPick,
}: {
  lesson: Lesson;
  line: number;
  runnable: ReadonlySet<number>;
  onPick: (line: number) => void;
}) {
  const scroller = useRef<HTMLOListElement>(null);
  const hint = useId();
  useEffect(() => {
    const box = scroller.current;
    const active = box?.querySelector<HTMLElement>(".active");
    if (!box || !active) return;
    box.scrollTo({ top: active.offsetTop - box.clientHeight / 2 + active.clientHeight / 2, behavior: scrollBehavior() });
  }, [line]);

  return (
    <section className="card panel code-panel" aria-label="Pseudocode">
      <PanelTitle icon="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01">Pseudocode</PanelTitle>
      <span id={hint} hidden>
        Play from this line
      </span>
      <ol className="pseudo" ref={scroller}>
        {lesson.pseudocode.map((row) => {
          const content = (
            <>
              <span className="ln">{row.id}</span>
              <span className="txt" style={{ paddingLeft: `${row.indent * 1.5}rem` }}>
                {highlight(row.text)}
              </span>
            </>
          );
          const current = row.id === line ? "step" : undefined;
          const playable = runnable.has(row.id);
          return (
            <li key={row.id} className={current && "active"} aria-current={playable ? undefined : current}>
              {playable ? (
                <button
                  type="button"
                  title="Play from here"
                  aria-describedby={hint}
                  aria-current={current}
                  onClick={() => onPick(row.id)}
                >
                  {content}
                </button>
              ) : (
                content
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function Variables({ step, previous, stepIndex }: { step: Step; previous: Step | undefined; stepIndex: number }) {
  const before = new Map(previous?.vars.map((v) => [v.name, v.value]));
  return (
    <section className="card panel" aria-label="Variables">
      <PanelTitle icon="M4 7h4M4 12h4M4 17h4M12 7h8M12 12h8M12 17h6">Variables</PanelTitle>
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
      <PanelTitle icon="M4 17l6-5-6-5M12 19h8">Output</PanelTitle>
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

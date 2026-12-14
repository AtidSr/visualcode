import { Suspense, lazy, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { requestLesson } from "./api";
import { examples, type Example } from "./examples";
import { LessonSchema, type Lesson } from "./lesson";
import { LessonView } from "./LessonView";
import type { LocalLanguage } from "./local/build-lesson";
import { detectLanguage } from "./local/detect";
import type { TraceSnippetPlan } from "./project/trace-snippet";
import { persistSiteStyle, readInitialSiteStyle, SITE_STYLES, parseSiteStyle, type SiteStyle } from "./siteStyle";
import iconUrl from "../assets/icon.svg";
import { LandingHero, LandingPreview, LandingShowcase } from "./LandingSections";

const ProjectMapView = lazy(() => import("./project/ui/ProjectMapView"));

type WorkspaceMode = "snippet" | "project";

interface TraceOrigin {
  title: string;
  file: string;
  note?: string;
}

/** Who builds the lesson: Claude, or the code itself running in the browser. */
type Source = "ai" | LocalLanguage;

type LessonRequest =
  | { kind: "empty" }
  | { kind: "loading"; source: Source; message: string }
  | { kind: "ready"; lesson: Lesson }
  | { kind: "error"; source: Source; message: string };

const AI_LOADING = "Claude is reading your code and tracing it step by step…";

export function App() {
  const [mode, setMode] = useState<WorkspaceMode>("snippet");
  const [projectMounted, setProjectMounted] = useState(false);
  const [traceOrigin, setTraceOrigin] = useState<TraceOrigin | null>(null);
  const [code, setCode] = useState("");
  const [request, setRequest] = useState<LessonRequest>({ kind: "empty" });
  const [lessonKey, setLessonKey] = useState(0);
  const [siteStyle, setSiteStyle] = useState<SiteStyle>(readInitialSiteStyle);
  const inflight = useRef<AbortController | null>(null);
  const latest = useRef(0);
  const stage = useRef<HTMLElement>(null);
  const detected = detectLanguage(code);
  const local = detected !== "other" ? detected : null;

  useEffect(() => {
    document.documentElement.dataset.style = siteStyle;
  }, [siteStyle]);

  function changeStyle(next: SiteStyle) {
    setSiteStyle(next);
    persistSiteStyle(next);
  }

  // On narrow screens the stage sits below the editor, so bring each new lesson into view.
  useEffect(() => {
    if (lessonKey > 0 && window.matchMedia("(max-width: 980px)").matches) {
      stage.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [lessonKey]);

  function show(next: LessonRequest) {
    if (next.kind === "ready") setLessonKey((k) => k + 1);
    setRequest(next);
  }

  async function explain() {
    if (!code.trim()) return;
    inflight.current?.abort();
    latest.current++;
    const controller = new AbortController();
    inflight.current = controller;
    show({ kind: "loading", source: "ai", message: AI_LOADING });
    try {
      const result = await requestLesson(code, controller.signal);
      show(result.kind === "error" ? { ...result, source: "ai" } : result);
    } catch {
      // Aborted by a newer request; that request owns the screen now.
    }
  }

  async function run(language: LocalLanguage, sourceCode = code) {
    if (!sourceCode.trim()) return;
    inflight.current?.abort();
    const id = ++latest.current;
    const update = (next: LessonRequest) => latest.current === id && show(next);
    update({ kind: "loading", source: language, message: "Running your code…" });
    const { runLocally } = await import("./local/run");
    const outcome = await runLocally(language, sourceCode, (message) => update({ kind: "loading", source: language, message }));
    update(outcome.kind === "error" ? { ...outcome, source: language } : outcome);
  }

  function handleTraceFunction(plan: TraceSnippetPlan) {
    setCode(plan.code);
    setMode("snippet");
    setTraceOrigin({
      title: plan.title,
      file: plan.file,
      ...(plan.mode === "ai-only" && plan.reason ? { note: plan.reason } : {}),
    });
    if (plan.mode === "local") {
      void run(plan.language, plan.code);
    } else {
      inflight.current?.abort();
      latest.current++;
      setRequest({ kind: "empty" });
    }
  }

  function openProjectMode() {
    setProjectMounted(true);
    setMode("project");
  }

  function loadExample(example: Example) {
    inflight.current?.abort();
    latest.current++;
    setTraceOrigin(null);
    setCode(example.code);
    show({ kind: "ready", lesson: LessonSchema.parse(example.lesson) });
  }

  function onEditorKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void (local ? run(local) : explain());
    } else if (event.key === "Tab" && !event.shiftKey) {
      event.preventDefault();
      const el = event.currentTarget;
      const { selectionStart: start, selectionEnd: end } = el;
      setCode(code.slice(0, start) + "    " + code.slice(end));
      requestAnimationFrame(() => el.setSelectionRange(start + 4, start + 4));
    }
  }

  const loading = request.kind === "loading";
  const busyWith = loading ? request.source : null;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand-lockup">
          <img src={iconUrl} alt="" width={30} height={30} className="brand-icon" />
          <span className="brand">VisualCode</span>
        </div>
        <nav className="mode-switch" aria-label="Workspace mode">
          <button
            type="button"
            className={mode === "snippet" ? "is-active" : ""}
            aria-pressed={mode === "snippet"}
            onClick={() => setMode("snippet")}
          >
            <TabIcon d="M8 7l-5 5 5 5M16 7l5 5-5 5M13.5 4l-3 16" />
            Code snippet
          </button>
          <button
            type="button"
            className={mode === "project" ? "is-active" : ""}
            aria-pressed={mode === "project"}
            onClick={openProjectMode}
          >
            <TabIcon d="M9 4 3 6v14l6-2 6 2 6-2V4l-6 2-6-2zM9 4v14M15 6v14" />
            Project map
          </button>
        </nav>
        <label className="style-picker">
          <span className="style-label">Style</span>
          <select
            className="style-select"
            value={siteStyle}
            onChange={(e) => {
              const parsed = parseSiteStyle(e.target.value);
              if (parsed) changeStyle(parsed);
            }}
            aria-label="Visual style"
          >
            {SITE_STYLES.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
      </header>

      {projectMounted && (
        <main className="pm-main" hidden={mode !== "project"}>
          <Suspense fallback={<div className="card pm-dropzone">Loading project map...</div>}>
            <ProjectMapView isVisible={mode === "project"} onTraceFunction={handleTraceFunction} />
          </Suspense>
        </main>
      )}
      <main className={request.kind === "empty" ? "layout is-landing" : "layout"} hidden={mode !== "snippet"}>
        <section className="card editor" aria-label="Your code">
          <div className="card-head">
            <h2>Your code</h2>
            <span className="lang-meta">{local ?? (request.kind === "ready" ? request.lesson.language : "Any language")}</span>
          </div>
          {traceOrigin && (
            <div className="trace-banner">
              <div className="trace-banner-head">
                <div>
                  <strong>From Project Map:</strong> <code>{traceOrigin.title}</code>{" "}
                  <span className="muted">({traceOrigin.file})</span>
                </div>
                <button type="button" className="pm-small-btn" onClick={openProjectMode}>
                  ← Back to Project map
                </button>
              </div>
              {traceOrigin.note && <p className="trace-banner-note">{traceOrigin.note}</p>}
            </div>
          )}
          <textarea
            className="code-input"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            onKeyDown={onEditorKey}
            placeholder={"Paste a function or a short program in any language…\n\nPython, JavaScript, TypeScript, Java, C++, Go, Rust, SQL, you name it."}
            spellCheck={false}
            aria-label="Code to explain"
          />
          {local ? (
            <div className="actions">
              <button className="primary" onClick={() => void run(local)} disabled={loading}>
                {busyWith === local ? "Running…" : "Run it (no AI)"}
                {!loading && <kbd>Ctrl ↵</kbd>}
              </button>
              <button className="secondary" onClick={() => void explain()} disabled={loading}>
                {busyWith === "ai" ? "Explaining…" : "Explain with AI"}
              </button>
            </div>
          ) : (
            <button className="primary" onClick={() => void explain()} disabled={!code.trim() || loading}>
              {busyWith === "ai" ? "Explaining…" : "Explain it"}
              {!loading && <kbd>Ctrl ↵</kbd>}
            </button>
          )}
          {detected === null && code.trim() && (
            <p className="run-as">
              No API key? Run it as{" "}
              <button className="link" onClick={() => void run("Python")} disabled={loading}>Python</button>,{" "}
              <button className="link" onClick={() => void run("JavaScript")} disabled={loading}>JavaScript</button> or{" "}
              <button className="link" onClick={() => void run("TypeScript")} disabled={loading}>TypeScript</button>
            </p>
          )}
          <div className="examples">
            <div className="examples-head">
              <span className="examples-label">Try an example</span>
              <span className="examples-count">{examples.length} lessons</span>
            </div>
            <div className="examples-list">
              {examples.map((example) => {
                const current = example.code === code;
                return (
                  <button
                    key={example.label}
                    className={current ? "example is-active" : "example"}
                    aria-current={current ? "true" : undefined}
                    onClick={() => loadExample(example)}
                  >
                    <svg viewBox="0 0 24 24" aria-hidden className="example-icon">
                      <path d="M6 3h8l4 4v14H6zM14 3v4h4" />
                    </svg>
                    {example.label}
                  </button>
                );
              })}
            </div>
          </div>
          <p className="editor-foot">
            <kbd>←</kbd>
            <kbd>→</kbd> to step, <kbd>Space</kbd> to play
          </p>
        </section>

        <section className="stage" aria-live="polite" ref={stage}>
          <Stage
            request={request}
            lessonKey={lessonKey}
            isActive={mode === "snippet"}
            onRetry={(source) => void (source === "ai" ? explain() : run(source))}
          />
        </section>
      </main>
    </div>
  );
}

function Stage(props: {
  request: LessonRequest;
  lessonKey: number;
  isActive: boolean;
  onRetry: (source: Source) => void;
}) {
  const { request, lessonKey, isActive, onRetry } = props;
  switch (request.kind) {
    case "empty":
      return (
        <div className="landing">
          <div className="card landing-main">
            <LandingHero />
            <LandingPreview />
          </div>
          <LandingShowcase />
        </div>
      );
    case "loading":
      return <LoadingState message={request.message} />;
    case "error":
      return (
        <div className="card notice error">
          <div className="notice-icon" aria-hidden>!</div>
          <div>
            <h2>{request.source === "ai" ? "Couldn't build that lesson" : "Couldn't run that code"}</h2>
            <p>{withInlineCode(request.message)}</p>
            <div className="notice-actions">
              <button className="secondary" onClick={() => onRetry(request.source)}>Try again</button>
              <span className="hint">
                {request.source === "ai"
                  ? "or pick an example on the left. Those work without Claude."
                  : "or use Explain with AI to have Claude read it instead."}
              </span>
            </div>
          </div>
        </div>
      );
    case "ready":
      return <LessonView key={lessonKey} lesson={request.lesson} isActive={isActive} />;
  }
}

function TabIcon({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="tab-icon">
      <path d={d} />
    </svg>
  );
}

/** Renders `backticked` spans of a server message as inline code. */
function withInlineCode(message: string) {
  return message.split("`").map((part, i) => (i % 2 === 1 ? <code key={i}>{part}</code> : part));
}

function LoadingState({ message }: { message: string }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(id);
  }, []);
  return (
    <div className="loading" aria-busy>
      <div className="card skeleton-card">
        <div className="sk sk-title" />
        <div className="sk sk-line" />
        <div className="sk sk-line short" />
      </div>
      <p className="loading-text">
        <span className="pulse-dot" /> {message} <span className="muted">{seconds}s</span>
      </p>
      <div className="panels">
        <div className="card skeleton-card tall">
          {Array.from({ length: 8 }, (_, i) => (
            <div key={i} className="sk sk-line" style={{ width: `${45 + ((i * 37) % 45)}%`, marginLeft: `${(i % 3) * 1.25}rem` }} />
          ))}
        </div>
        <div className="side">
          <div className="card skeleton-card">
            <div className="sk sk-line" />
            <div className="sk sk-line" />
          </div>
          <div className="card skeleton-card">
            <div className="sk sk-line short" />
          </div>
        </div>
      </div>
    </div>
  );
}

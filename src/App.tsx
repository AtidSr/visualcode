import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { requestLesson } from "./api";
import { examples, type Example } from "./examples";
import { LessonSchema, type Lesson } from "./lesson";
import { LessonView } from "./LessonView";
import iconUrl from "../assets/icon.svg";

type LessonRequest =
  | { kind: "empty" }
  | { kind: "loading" }
  | { kind: "ready"; lesson: Lesson }
  | { kind: "error"; message: string };

export function App() {
  const [code, setCode] = useState("");
  const [request, setRequest] = useState<LessonRequest>({ kind: "empty" });
  const [lessonKey, setLessonKey] = useState(0);
  const inflight = useRef<AbortController | null>(null);
  const stage = useRef<HTMLElement>(null);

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
    const controller = new AbortController();
    inflight.current = controller;
    show({ kind: "loading" });
    try {
      show(await requestLesson(code, controller.signal));
    } catch {
      // Aborted by a newer request; that request owns the screen now.
    }
  }

  function loadExample(example: Example) {
    inflight.current?.abort();
    setCode(example.code);
    show({ kind: "ready", lesson: LessonSchema.parse(example.lesson) });
  }

  function onEditorKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void explain();
    } else if (event.key === "Tab" && !event.shiftKey) {
      event.preventDefault();
      const el = event.currentTarget;
      const { selectionStart: start, selectionEnd: end } = el;
      setCode(code.slice(0, start) + "    " + code.slice(end));
      requestAnimationFrame(() => el.setSelectionRange(start + 4, start + 4));
    }
  }

  const loading = request.kind === "loading";

  return (
    <div className="app">
      <header className="topbar">
        <img src={iconUrl} alt="" width={28} height={28} />
        <span className="brand">VisualCode</span>
        <span className="tagline">Paste code. Watch it run.</span>
      </header>

      <main className="layout">
        <section className="card editor" aria-label="Your code">
          <div className="card-head">
            <h2>Your code</h2>
            <span className="chip">{request.kind === "ready" ? request.lesson.language : "Any language"}</span>
          </div>
          <textarea
            className="code-input"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            onKeyDown={onEditorKey}
            placeholder={"Paste a function or a short program in any language…\n\nPython, JavaScript, Java, C++, Go, Rust, SQL, you name it."}
            spellCheck={false}
            aria-label="Code to explain"
          />
          <button className="primary" onClick={() => void explain()} disabled={!code.trim() || loading}>
            {loading ? "Explaining…" : "Explain it"}
            {!loading && <kbd>Ctrl ↵</kbd>}
          </button>
          <div className="examples">
            <span className="examples-label">Try an example</span>
            <div className="examples-list">
              {examples.map((example) => (
                <button key={example.label} className="example" onClick={() => loadExample(example)}>
                  {example.label}
                </button>
              ))}
            </div>
          </div>
        </section>

        <section className="stage" aria-live="polite" ref={stage}>
          <Stage request={request} lessonKey={lessonKey} onRetry={() => void explain()} />
        </section>
      </main>
    </div>
  );
}

function Stage({ request, lessonKey, onRetry }: { request: LessonRequest; lessonKey: number; onRetry: () => void }) {
  switch (request.kind) {
    case "empty":
      return <EmptyState />;
    case "loading":
      return <LoadingState />;
    case "error":
      return (
        <div className="card notice error">
          <div className="notice-icon" aria-hidden>!</div>
          <div>
            <h2>Couldn't build that lesson</h2>
            <p>{withInlineCode(request.message)}</p>
            <div className="notice-actions">
              <button className="secondary" onClick={onRetry}>Try again</button>
              <span className="hint">or pick an example on the left. Those work without Claude.</span>
            </div>
          </div>
        </div>
      );
    case "ready":
      return <LessonView key={lessonKey} lesson={request.lesson} />;
  }
}

/** Renders `backticked` spans of a server message as inline code. */
function withInlineCode(message: string) {
  return message.split("`").map((part, i) => (i % 2 === 1 ? <code key={i}>{part}</code> : part));
}

function EmptyState() {
  return (
    <div className="card empty">
      <h1>See how code thinks.</h1>
      <p className="lede">Paste any code and Claude turns it into plain-English pseudocode, then plays it back one line at a time, so you can watch every variable change.</p>
      <ol className="how">
        <li><span>1</span>Paste code in any language</li>
        <li><span>2</span>Read it as simple pseudocode</li>
        <li><span>3</span>Step through it like a movie</li>
      </ol>
      <p className="hint">No code handy? Try one of the examples on the left.</p>
    </div>
  );
}

function LoadingState() {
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
        <span className="pulse-dot" /> Claude is reading your code and tracing it step by step… <span className="muted">{seconds}s</span>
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

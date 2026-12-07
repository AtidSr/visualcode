import type { FunctionNode, ProjectMap } from "../types";

export function FunctionList(props: {
  functionIds: string[];
  map: ProjectMap;
  onTraceFunction: (functionId: string) => void;
  title?: string;
  apiBadge?: boolean;
}) {
  const fns = props.functionIds
    .map((id) => props.map.functions[id])
    .filter((f): f is FunctionNode => Boolean(f));
  if (fns.length === 0) return null;

  const list = (
    <div className="pm-fn-list">
      {fns.map((fn) => (
        <div key={fn.id} className="pm-fn-row">
          <div className="pm-fn-meta">
            <code className="pm-fn-sig">{fn.name}({fn.params.join(", ")})</code>
            <div className="pm-badges">
              <span className={`pm-badge ${props.apiBadge ? "pm-env-server" : "pm-badge-file"}`}>
                {props.apiBadge ? "API" : fn.kind}
              </span>
              {fn.isAsync && <span className="pm-badge pm-badge-file">async</span>}
              {fn.fetches.map((url) => (
                <span key={url} className="pm-badge pm-badge-fetch">fetch {url}</span>
              ))}
            </div>
          </div>
          <button
            type="button"
            className="pm-trace-btn"
            data-trace-fn={fn.id}
            onClick={() => props.onTraceFunction(fn.id)}
          >
            Trace function
          </button>
        </div>
      ))}
    </div>
  );

  if (!props.title) return list;
  return (
    <div className="pm-kv">
      <span className="pm-k">{props.title}</span>
      {list}
    </div>
  );
}

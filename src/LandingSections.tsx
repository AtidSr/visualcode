import stageBgUrl from "../assets/stage-bg.svg";
import stageMidUrl from "../assets/stage-mid.svg";
import stageFgUrl from "../assets/stage-fg.svg";

export function LandingHero() {
  return (
    <section className="hero" aria-label="Introduction">
      <span className="kicker">Step-by-step code tracer</span>
      <h1>See how code thinks.</h1>
      <p className="hero-copy">
        Paste code and watch it run line by line in plain-English pseudocode with every variable change. Python, JavaScript, and TypeScript run locally in your browser.
      </p>
    </section>
  );
}

export function LandingPreview() {
  return (
    <div className="card empty">
      <div className="card-head">
        <h2 className="kicker">Sample execution trace</h2>
        <span className="lang-meta">bubble_sort([5, 2, 4, 1])</span>
      </div>

      <div className="preview-narration">
        <div className="preview-step-meta">
          <span className="kicker">Step 4 / 18</span>
          <span className="preview-line-tag">line 5</span>
        </div>
        <p className="preview-explain">
          5 is greater than 2, so swap items[0] and items[1] to push the larger value right.
        </p>
      </div>

      <div className="preview-memory">
        <div className="preview-memory-head">
          <span className="preview-section-label">Memory state for items</span>
          <span className="preview-legend">items[0] and items[1] swapped</span>
        </div>
        <div className="preview-array">
          <div className="preview-cell is-swap">
            <span className="preview-cell-val">2</span>
            <span className="preview-cell-idx">items[0]</span>
          </div>
          <div className="preview-cell is-swap">
            <span className="preview-cell-val">5</span>
            <span className="preview-cell-idx">items[1]</span>
          </div>
          <div className="preview-cell">
            <span className="preview-cell-val">4</span>
            <span className="preview-cell-idx">items[2]</span>
          </div>
          <div className="preview-cell">
            <span className="preview-cell-val">1</span>
            <span className="preview-cell-idx">items[3]</span>
          </div>
        </div>
      </div>

      <div className="preview-split">
        <ol className="preview-pseudo" aria-label="Sample pseudocode">
          <li>
            <span className="preview-ln">3</span>
            <span><b>FOR</b> pass i <b>FROM</b> 0 <b>TO</b> 2</span>
          </li>
          <li>
            <span className="preview-ln">4</span>
            <span className="preview-indent-1"><b>IF</b> items[j] &gt; items[j + 1]</span>
          </li>
          <li className="is-active">
            <span className="preview-ln">5</span>
            <span className="preview-indent-2"><b>SWAP</b> items[0] and items[1]</span>
          </li>
          <li>
            <span className="preview-ln">6</span>
            <span><b>RETURN</b> sorted items</span>
          </li>
        </ol>

        <table className="preview-vars" aria-label="Sample variable state">
          <tbody>
            <tr>
              <th scope="row">i</th>
              <td><code>0</code></td>
            </tr>
            <tr>
              <th scope="row">j</th>
              <td><code>0</code></td>
            </tr>
            <tr className="is-changed">
              <th scope="row">items</th>
              <td>
                <s className="preview-old">[5, 2, 4, 1]</s>
                <code>[2, 5, 4, 1]</code>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div className="preview-runtime">
        <span>Python, JS, and TS run locally in your browser with no API key.</span>
        <span>Claude explains any other language.</span>
      </div>
    </div>
  );
}

export function LandingShowcase() {
  return (
    <section className="showcase" aria-label="Layered execution architecture">
      <div className="card showcase-copy">
        <span className="kicker">How it works</span>
        <h2>Every execution step, separated by layer</h2>
        <p className="showcase-desc">
          VisualCode splits each program into three synchronized views so you can trace source syntax, plain-English steps, and live memory updates without losing context.
        </p>
        <dl className="showcase-layers">
          <div>
            <dt>Source plane</dt>
            <dd>Original Python, JavaScript, TypeScript, or any language you paste.</dd>
          </div>
          <div>
            <dt>Pseudocode frame</dt>
            <dd>Active line highlights synced to plain-English step narration.</dd>
          </div>
          <div>
            <dt>Memory and trace</dt>
            <dd>Variable diffs, swaps, call frames, and console output at every tick.</dd>
          </div>
        </dl>
      </div>
      <div className="visual-stage" aria-hidden="true">
        <img src={stageBgUrl} alt="" className="stage-layer stage-layer-bg" />
        <img src={stageMidUrl} alt="" className="stage-layer stage-layer-mid" />
        <img src={stageFgUrl} alt="" className="stage-layer stage-layer-fg" />
      </div>
    </section>
  );
}

import type { LocalLanguage } from "./build-lesson";

/** A language VisualCode can run locally, "other" for one it can't, or null when the code doesn't say. */
export type Detected = LocalLanguage | "other" | null;

const OTHER = [
  /^\s*(public|private|protected)\s+(static\s+)?(class|void|int|String|static)\b/m,
  /\bSystem\.out\.print/,
  /#include\s*[<"]/,
  /\bint\s+main\s*\(/,
  /\bstd::/,
  /\bprintf\s*\(/,
  /^\s*package\s+\w+/m,
  /^\s*func\s+\w+\s*\(/m,
  /\bfmt\.Print/,
  /^\s*fn\s+\w+\s*\(/m,
  /\blet\s+mut\b/,
  /\bprintln!\s*\(/,
  /<\?php/,
  /^\s*\$\w+\s*=/m,
  /\bConsole\.Write/,
  /^\s*using\s+System/m,
  /^\s*(interface|type)\s+\w+\s*[={<]/m,
  /:\s*(number|string|boolean)\b/,
  /^\s*end\s*$/m,
  /^\s*puts\s/m,
  /^\s*SELECT\b/im,
];

const PYTHON = [
  /^\s*def\s+\w+\s*\(.*\)\s*(->\s*[^:]+)?:\s*(#.*)?$/m,
  /^\s*(if|elif|while|for|else|try|except|with|class)\b[^{;]*:\s*(#.*)?$/m,
  /^\s*print\s*\(/m,
  /^\s*(import\s+\w+\s*$|from\s+\w+\s+import\b)/m,
  /\b(None|True|False|elif|self)\b/,
  /^\s*#/m,
];

const JAVASCRIPT = [
  /\bfunction\b/,
  /=>/,
  /\b(const|let|var)\s+\w+/,
  /\bconsole\.log\s*\(/,
  /;\s*$/m,
  /[{}]\s*$/m,
  /===|!==/,
  /^\s*\/\//m,
  /\b(null|undefined|true|false)\b/,
];

export function detectLanguage(code: string): Detected {
  if (!code.trim() || OTHER.some((re) => re.test(code))) return code.trim() ? "other" : null;
  const python = PYTHON.filter((re) => re.test(code)).length;
  const javascript = JAVASCRIPT.filter((re) => re.test(code)).length;
  if (python > javascript && (python >= 2 || javascript === 0)) return "Python";
  if (javascript > python && (javascript >= 2 || python === 0)) return "JavaScript";
  return null;
}

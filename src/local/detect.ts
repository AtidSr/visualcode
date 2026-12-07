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

const TYPESCRIPT = [
  /^\s*(export\s+)?(interface|type)\s+\w+(\s*<[^>]+>)?\s*[={]/m,
  /^\s*(export\s+)?enum\s+\w+\s*\{/m,
  /:\s*(number|string|boolean|void|never|unknown|any)\b(\[\])?/,
  /\)\s*:\s*\w+(\s*<[^>]+>)?(\[\])?\s*(\{|=>)/,
  /:\s*(Array|Record|Map|Set|Partial|Readonly|Promise)\s*</,
  /\b(const|let|var)\s+\w+\s*:\s*[A-Za-z_$][\w$<>\[\]\s|&?]*=/,
  /^\s*(public|private|protected|readonly)\s+\w+\s*[:;=]/m,
  /\bas\s+(const|number|string|boolean|unknown|any|never|\w+\[\])\b/,
];

export function detectLanguage(code: string): Detected {
  if (!code.trim() || OTHER.some((re) => re.test(code))) return code.trim() ? "other" : null;
  const python = PYTHON.filter((re) => re.test(code)).length;
  const javascript = JAVASCRIPT.filter((re) => re.test(code)).length;
  const typescript = TYPESCRIPT.filter((re) => re.test(code)).length;
  if (typescript > python && (python === 0 || (typescript >= 2 && javascript > 0))) return "TypeScript";
  if (python > javascript && (python >= 2 || javascript === 0)) return "Python";
  if (javascript > python && (javascript >= 2 || python === 0)) return "JavaScript";
  return null;
}

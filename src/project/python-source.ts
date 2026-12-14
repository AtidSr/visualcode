export interface PythonImport {
  specifier: string;
  local: string;
  imported: string;
  statement: string;
}

export interface PythonStatement {
  text: string;
  endLine: number;
}

function scanPython(text: string, onCode: (ch: string, index: number) => boolean | void): void {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (onCode(ch, i) === false) return;
  }
}

export function stripPythonComment(line: string): string {
  let cut = line.length;
  scanPython(line, (ch, i) => {
    if (ch !== "#") return;
    cut = i;
    return false;
  });
  return line.slice(0, cut);
}

export function bracketDelta(text: string): number {
  let delta = 0;
  scanPython(stripPythonComment(text), (ch) => {
    if (ch === "(" || ch === "[" || ch === "{") delta++;
    else if (ch === ")" || ch === "]" || ch === "}") delta--;
  });
  return delta;
}

export function findTopLevelChar(text: string, target: string): number {
  let depth = 0;
  let found = -1;
  scanPython(text, (ch, i) => {
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === target && depth === 0) {
      found = i;
      return false;
    }
  });
  return found;
}

export function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let rest = text;
  for (let comma = findTopLevelChar(rest, ","); comma >= 0; comma = findTopLevelChar(rest, ",")) {
    parts.push(rest.slice(0, comma).trim());
    rest = rest.slice(comma + 1);
  }
  if (rest.trim()) parts.push(rest.trim());
  return parts.filter(Boolean);
}

/** Joins the physical lines of a statement whose brackets stay open, with comments removed. */
export function readStatement(lines: string[], start: number): PythonStatement {
  let text = stripPythonComment(lines[start]!).trim();
  let depth = bracketDelta(text);
  let end = start;
  while (depth > 0 && end + 1 < lines.length) {
    const next = stripPythonComment(lines[++end]!).trim();
    text += ` ${next}`;
    depth += bracketDelta(next);
  }
  return { text, endLine: end };
}

export function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/** The index after the last line of the block that starts at `headerEnd + 1` and is indented under column 0. */
export function topLevelBlockEnd(lines: string[], headerEnd: number): number {
  let k = headerEnd + 1;
  while (k < lines.length) {
    const trimmed = lines[k]!.trim();
    if (trimmed && !trimmed.startsWith("#") && indentOf(lines[k]!) === 0) break;
    k++;
  }
  return k;
}

/** Parses one `import …` or `from … import …` statement; `from x import *` yields no bindings. */
export function parsePythonImport(statement: string): PythonImport[] | null {
  if (statement.startsWith("import ")) {
    const out: PythonImport[] = [];
    for (const item of splitTopLevelCommas(statement.slice("import ".length))) {
      const m = item.match(/^([A-Za-z_][\w.]*)(?:\s+as\s+([A-Za-z_]\w*))?$/);
      if (!m) continue;
      const specifier = m[1]!;
      out.push({
        specifier,
        local: m[2] ?? specifier.split(".")[0]!,
        imported: "*",
        statement: m[2] ? `import ${specifier} as ${m[2]}` : `import ${specifier}`,
      });
    }
    return out;
  }

  const from = statement.match(/^from\s+(\.+[A-Za-z0-9_.]*|[A-Za-z_][\w.]*)\s+import\s+(.+)$/);
  if (!from) return null;
  const base = from[1]!;
  let names = from[2]!.trim();
  if (names.startsWith("(") && names.endsWith(")")) names = names.slice(1, -1);
  const out: PythonImport[] = [];
  for (const item of splitTopLevelCommas(names)) {
    const m = item.match(/^([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?$/);
    if (!m) continue;
    const imported = m[1]!;
    const local = m[2] ?? imported;
    out.push({
      specifier: /^\.+$/.test(base) ? `${base}${imported}` : `${base}.${imported}`,
      local,
      imported,
      statement: `from ${base} import ${imported}${local !== imported ? ` as ${local}` : ""}`,
    });
  }
  return out;
}

export function rootPythonPackage(specifier: string): string {
  return specifier.startsWith(".") ? "" : specifier.split(".")[0]!;
}

export function pythonModuleName(filePath: string): string {
  const parts = filePath.replace(/\.py$/, "").split("/");
  const last = parts[parts.length - 1]!;
  return last === "__init__" ? (parts[parts.length - 2] ?? "") : last;
}

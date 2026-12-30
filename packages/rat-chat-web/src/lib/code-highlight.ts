export type HighlightTokenKind =
  | "plain"
  | "keyword"
  | "string"
  | "number"
  | "comment"
  | "type"
  | "function"
  | "property"
  | "operator"
  | "punctuation"
  | "add"
  | "remove"
  | "hunk";

export interface HighlightToken {
  kind: HighlightTokenKind;
  text: string;
}

export interface NormalizedLanguage {
  id: string;
  label: string;
}

export interface HighlightedCode {
  language: NormalizedLanguage;
  lines: HighlightToken[][];
  lineCount: number;
}

const LANGUAGE_MAP: Record<string, NormalizedLanguage> = {
  ts: { id: "typescript", label: "TypeScript" },
  tsx: { id: "typescript", label: "TSX" },
  typescript: { id: "typescript", label: "TypeScript" },
  js: { id: "javascript", label: "JavaScript" },
  jsx: { id: "javascript", label: "JSX" },
  mjs: { id: "javascript", label: "JavaScript" },
  cjs: { id: "javascript", label: "JavaScript" },
  javascript: { id: "javascript", label: "JavaScript" },
  rs: { id: "rust", label: "Rust" },
  rust: { id: "rust", label: "Rust" },
  py: { id: "python", label: "Python" },
  python: { id: "python", label: "Python" },
  go: { id: "go", label: "Go" },
  golang: { id: "go", label: "Go" },
  sh: { id: "bash", label: "Shell" },
  bash: { id: "bash", label: "Bash" },
  zsh: { id: "bash", label: "Zsh" },
  shell: { id: "bash", label: "Shell" },
  console: { id: "bash", label: "Shell" },
  json: { id: "json", label: "JSON" },
  jsonc: { id: "json", label: "JSONC" },
  yaml: { id: "yaml", label: "YAML" },
  yml: { id: "yaml", label: "YAML" },
  toml: { id: "toml", label: "TOML" },
  sql: { id: "sql", label: "SQL" },
  css: { id: "css", label: "CSS" },
  scss: { id: "css", label: "SCSS" },
  html: { id: "html", label: "HTML" },
  xml: { id: "html", label: "XML" },
  svg: { id: "html", label: "SVG" },
  diff: { id: "diff", label: "Diff" },
  patch: { id: "diff", label: "Patch" },
  swift: { id: "swift", label: "Swift" },
  c: { id: "c", label: "C" },
  h: { id: "c", label: "C Header" },
  cpp: { id: "cpp", label: "C++" },
  cc: { id: "cpp", label: "C++" },
  cxx: { id: "cpp", label: "C++" },
  lua: { id: "lua", label: "Lua" },
  md: { id: "markdown", label: "Markdown" },
  markdown: { id: "markdown", label: "Markdown" },
  text: { id: "text", label: "Plain text" },
  txt: { id: "text", label: "Plain text" },
  plaintext: { id: "text", label: "Plain text" },
};

const KEYWORDS_BY_LANG: Record<string, ReadonlySet<string>> = {
  typescript: new Set([
    "abstract", "as", "async", "await", "break", "case", "catch", "class",
    "const", "continue", "debugger", "declare", "default", "delete", "do",
    "else", "enum", "export", "extends", "false", "finally", "for", "from",
    "function", "get", "if", "implements", "import", "in", "infer",
    "instanceof", "interface", "is", "keyof", "let", "module", "namespace",
    "never", "new", "null", "of", "override", "package", "private",
    "protected", "public", "readonly", "return", "satisfies", "set", "static",
    "super", "switch", "this", "throw", "true", "try", "type", "typeof",
    "undefined", "unknown", "var", "void", "while", "with", "yield",
  ]),
  javascript: new Set([
    "async", "await", "break", "case", "catch", "class", "const", "continue",
    "debugger", "default", "delete", "do", "else", "export", "extends",
    "false", "finally", "for", "from", "function", "get", "if", "import",
    "in", "instanceof", "let", "new", "null", "of", "return", "set", "static",
    "super", "switch", "this", "throw", "true", "try", "typeof", "undefined",
    "var", "void", "while", "with", "yield",
  ]),
  rust: new Set([
    "as", "async", "await", "break", "const", "continue", "crate", "dyn",
    "else", "enum", "extern", "false", "fn", "for", "if", "impl", "in", "let",
    "loop", "match", "mod", "move", "mut", "pub", "ref", "return", "self",
    "Self", "static", "struct", "super", "trait", "true", "type", "unsafe",
    "use", "where", "while", "Some", "None", "Ok", "Err",
  ]),
  python: new Set([
    "and", "as", "assert", "async", "await", "break", "class", "continue",
    "def", "del", "elif", "else", "except", "False", "finally", "for", "from",
    "global", "if", "import", "in", "is", "lambda", "None", "nonlocal", "not",
    "or", "pass", "raise", "return", "True", "try", "while", "with", "yield",
    "match", "case", "self",
  ]),
  go: new Set([
    "break", "case", "chan", "const", "continue", "default", "defer", "else",
    "fallthrough", "false", "for", "func", "go", "goto", "if", "import",
    "interface", "iota", "map", "nil", "package", "range", "return", "select",
    "struct", "switch", "true", "type", "var",
  ]),
  bash: new Set([
    "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while",
    "until", "case", "esac", "function", "select", "return", "exit", "export",
    "local", "readonly", "set", "unset", "shift", "trap", "exec", "eval",
    "source", "true", "false", "echo", "printf", "cd", "pwd", "test",
  ]),
  sql: new Set([
    "select", "from", "where", "join", "inner", "left", "right", "outer",
    "full", "on", "as", "and", "or", "not", "in", "is", "null", "true",
    "false", "order", "by", "group", "having", "limit", "offset", "insert",
    "into", "values", "update", "set", "delete", "create", "table", "index",
    "view", "alter", "drop", "distinct", "union", "all", "case", "when",
    "then", "else", "end", "with", "returning", "primary", "key", "foreign",
    "references", "exists", "like", "between", "asc", "desc",
  ]),
  swift: new Set([
    "actor", "as", "associatedtype", "async", "await", "break", "case",
    "catch", "class", "continue", "default", "defer", "deinit", "do", "else",
    "enum", "extension", "fallthrough", "false", "fileprivate", "for", "func",
    "guard", "if", "import", "in", "init", "inout", "internal", "is", "let",
    "nil", "nonisolated", "open", "operator", "override", "private",
    "protocol", "public", "repeat", "rethrows", "return", "self", "Self",
    "some", "static", "struct", "subscript", "super", "switch", "throw",
    "throws", "true", "try", "typealias", "var", "where", "while",
  ]),
  c: new Set([
    "auto", "break", "case", "char", "const", "continue", "default", "do",
    "double", "else", "enum", "extern", "float", "for", "goto", "if",
    "inline", "int", "long", "NULL", "register", "restrict", "return",
    "short", "signed", "sizeof", "static", "struct", "switch", "typedef",
    "union", "unsigned", "void", "volatile", "while", "bool", "true", "false",
  ]),
  cpp: new Set([
    "alignas", "alignof", "auto", "bool", "break", "case", "catch", "char",
    "class", "const", "constexpr", "continue", "default", "delete", "do",
    "double", "else", "enum", "explicit", "export", "extern", "false",
    "float", "for", "friend", "goto", "if", "inline", "int", "long",
    "mutable", "namespace", "new", "noexcept", "nullptr", "operator",
    "override", "private", "protected", "public", "return", "short", "signed",
    "sizeof", "static", "struct", "switch", "template", "this", "throw",
    "true", "try", "typedef", "typename", "union", "unsigned", "using",
    "virtual", "void", "volatile", "while",
  ]),
  lua: new Set([
    "and", "break", "do", "else", "elseif", "end", "false", "for", "function",
    "goto", "if", "in", "local", "nil", "not", "or", "repeat", "return",
    "then", "true", "until", "while",
  ]),
};

const MAX_CACHE_ENTRIES = 160;
const MAX_HIGHLIGHT_CHARS = 80_000;

interface CacheEntry {
  langId: string;
  code: string;
  result: HighlightedCode;
}

const highlightCache = new Map<string, CacheEntry>();

function fastHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${text.length}:${(h >>> 0).toString(36)}`;
}

export function languageFromPath(filePath?: string | null): string | undefined {
  if (!filePath) return undefined;
  const withoutQuery = filePath.split(/[?#]/)[0];
  const base = withoutQuery.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  if (!base) return undefined;
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "bash";
  if (base === "makefile" || base === "gnumakefile") return "bash";
  if (base === "cargo.lock") return "toml";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return undefined;
  const ext = base.slice(dot + 1);
  return ext in LANGUAGE_MAP ? ext : undefined;
}

export function normalizeCodeLanguage(raw?: string | null): NormalizedLanguage {
  if (!raw) return { id: "text", label: "Plain text" };
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^language-/, "")
    .split(/[\s:{]/)[0];
  if (!cleaned) return { id: "text", label: "Plain text" };
  const known = LANGUAGE_MAP[cleaned];
  if (known) return known;
  return {
    id: cleaned,
    label: cleaned.length <= 4 ? cleaned.toUpperCase() : cleaned[0].toUpperCase() + cleaned.slice(1),
  };
}

export function splitCodeLines(code: string): string[] {
  if (!code) return [""];
  const normalized = code.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function pushToken(line: HighlightToken[], kind: HighlightTokenKind, text: string): void {
  if (!text) return;
  const last = line[line.length - 1];
  if (last && last.kind === kind) {
    last.text += text;
  } else {
    line.push({ kind, text });
  }
}

function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 ||
    c === 36
  );
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    (c >= 48 && c <= 57) ||
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 ||
    c === 36
  );
}

function isDigit(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function tokenizeDiff(lines: string[]): HighlightToken[][] {
  return lines.map((line) => {
    if (line.startsWith("@@")) return [{ kind: "hunk", text: line }];
    if (line.startsWith("+++") || line.startsWith("---")) {
      return [{ kind: "comment", text: line }];
    }
    if (line.startsWith("+")) return [{ kind: "add", text: line }];
    if (line.startsWith("-")) return [{ kind: "remove", text: line }];
    return [{ kind: "plain", text: line }];
  });
}

function tokenizeJson(lines: string[]): HighlightToken[][] {
  const out: HighlightToken[][] = [];
  for (const line of lines) {
    const tokens: HighlightToken[] = [];
    let i = 0;
    while (i < line.length) {
      const ch = line[i];
      if (ch === "/" && line[i + 1] === "/") {
        pushToken(tokens, "comment", line.slice(i));
        break;
      }
      if (ch === '"') {
        let end = i + 1;
        while (end < line.length) {
          if (line[end] === "\\") {
            end += 2;
            continue;
          }
          if (line[end] === '"') {
            end += 1;
            break;
          }
          end += 1;
        }
        const slice = line.slice(i, end);
        let look = end;
        while (look < line.length && (line[look] === " " || line[look] === "\t")) {
          look += 1;
        }
        pushToken(tokens, line[look] === ":" ? "property" : "string", slice);
        i = end;
        continue;
      }
      if ((ch === "-" && isDigit(line[i + 1] ?? "")) || isDigit(ch)) {
        let end = i + 1;
        while (end < line.length && /[0-9.eE+-]/.test(line[end])) end += 1;
        pushToken(tokens, "number", line.slice(i, end));
        i = end;
        continue;
      }
      if (line.startsWith("true", i) || line.startsWith("false", i) || line.startsWith("null", i)) {
        const kw = line.startsWith("false", i) ? "false" : line.startsWith("true", i) ? "true" : "null";
        if (!isIdentPart(line[i + kw.length] ?? " ")) {
          pushToken(tokens, "keyword", kw);
          i += kw.length;
          continue;
        }
      }
      if ("{}[]:,".includes(ch)) {
        pushToken(tokens, "punctuation", ch);
        i += 1;
        continue;
      }
      pushToken(tokens, "plain", ch);
      i += 1;
    }
    out.push(tokens);
  }
  return out;
}

function tokenizeYamlOrToml(lines: string[], isToml: boolean): HighlightToken[][] {
  return lines.map((line) => {
    const tokens: HighlightToken[] = [];
    const trimmed = line.trimStart();
    const indent = line.slice(0, line.length - trimmed.length);
    if (indent) pushToken(tokens, "plain", indent);

    if (trimmed.startsWith("#")) {
      pushToken(tokens, "comment", trimmed);
      return tokens;
    }
    if (isToml && trimmed.startsWith("[")) {
      pushToken(tokens, "type", trimmed);
      return tokens;
    }

    const sep = isToml ? "=" : ":";
    const sepIdx = trimmed.indexOf(sep);
    if (sepIdx > 0 && !trimmed.startsWith("-") && !trimmed.startsWith('"') && !trimmed.startsWith("'")) {
      const key = trimmed.slice(0, sepIdx);
      const rest = trimmed.slice(sepIdx + 1);
      pushToken(tokens, "property", key);
      pushToken(tokens, "punctuation", sep);
      const valMatch = rest.match(/^(\s*)(.*?)(\s+#.*)?$/);
      if (valMatch) {
        if (valMatch[1]) pushToken(tokens, "plain", valMatch[1]);
        const value = valMatch[2];
        if (value) {
          if (value === "true" || value === "false" || value === "null" || value === "~") {
            pushToken(tokens, "keyword", value);
          } else if (/^-?\d+(\.\d+)?$/.test(value)) {
            pushToken(tokens, "number", value);
          } else if (
            (value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))
          ) {
            pushToken(tokens, "string", value);
          } else {
            pushToken(tokens, "plain", value);
          }
        }
        if (valMatch[3]) pushToken(tokens, "comment", valMatch[3]);
        return tokens;
      }
    }

    pushToken(tokens, "plain", trimmed);
    return tokens;
  });
}

function tokenizeHtml(lines: string[]): HighlightToken[][] {
  return lines.map((line) => {
    const tokens: HighlightToken[] = [];
    let i = 0;
    while (i < line.length) {
      if (line.startsWith("<!--", i)) {
        const end = line.indexOf("-->", i + 4);
        const stop = end === -1 ? line.length : end + 3;
        pushToken(tokens, "comment", line.slice(i, stop));
        i = stop;
        continue;
      }
      if (line[i] === "<") {
        const close = line.indexOf(">", i + 1);
        if (close === -1) {
          pushToken(tokens, "plain", line.slice(i));
          break;
        }
        const tagBody = line.slice(i + 1, close);
        pushToken(tokens, "punctuation", "<");
        const tagMatch = tagBody.match(/^(\/?)([A-Za-z0-9:_-]+)([\s\S]*?)(\/?)$/);
        if (tagMatch) {
          if (tagMatch[1]) pushToken(tokens, "punctuation", tagMatch[1]);
          pushToken(tokens, "keyword", tagMatch[2]);
          const attrs = tagMatch[3];
          let a = 0;
          while (a < attrs.length) {
            const ch = attrs[a];
            if (ch === '"' || ch === "'") {
              let end = a + 1;
              while (end < attrs.length && attrs[end] !== ch) end += 1;
              if (end < attrs.length) end += 1;
              pushToken(tokens, "string", attrs.slice(a, end));
              a = end;
            } else if (isIdentStart(ch)) {
              let end = a + 1;
              while (end < attrs.length && /[A-Za-z0-9:_-]/.test(attrs[end])) end += 1;
              pushToken(tokens, "property", attrs.slice(a, end));
              a = end;
            } else if (ch === "=") {
              pushToken(tokens, "operator", ch);
              a += 1;
            } else {
              pushToken(tokens, "plain", ch);
              a += 1;
            }
          }
          if (tagMatch[4]) pushToken(tokens, "punctuation", tagMatch[4]);
        } else {
          pushToken(tokens, "plain", tagBody);
        }
        pushToken(tokens, "punctuation", ">");
        i = close + 1;
        continue;
      }
      const nextTag = line.indexOf("<", i);
      const stop = nextTag === -1 ? line.length : nextTag;
      pushToken(tokens, "plain", line.slice(i, stop));
      i = stop;
    }
    return tokens;
  });
}

function tokenizeGenericCode(lines: string[], langId: string): HighlightToken[][] {
  const keywords = KEYWORDS_BY_LANG[langId];
  const hashComments = langId === "python" || langId === "bash";
  const dashComments = langId === "sql" || langId === "lua";
  const slashComments = !hashComments && !dashComments;
  const caseInsensitiveKeywords = langId === "sql";
  const supportBlockComments = slashComments || langId === "sql";

  let inBlockComment = false;
  const out: HighlightToken[][] = [];

  for (const line of lines) {
    const tokens: HighlightToken[] = [];
    let i = 0;

    while (i < line.length) {
      if (inBlockComment) {
        const end = line.indexOf("*/", i);
        if (end === -1) {
          pushToken(tokens, "comment", line.slice(i));
          break;
        }
        pushToken(tokens, "comment", line.slice(i, end + 2));
        inBlockComment = false;
        i = end + 2;
        continue;
      }

      const ch = line[i];
      const next = line[i + 1] ?? "";

      // Comments
      if (slashComments && ch === "/" && next === "/") {
        pushToken(tokens, "comment", line.slice(i));
        break;
      }
      if (supportBlockComments && ch === "/" && next === "*") {
        const end = line.indexOf("*/", i + 2);
        if (end === -1) {
          pushToken(tokens, "comment", line.slice(i));
          inBlockComment = true;
          break;
        }
        pushToken(tokens, "comment", line.slice(i, end + 2));
        i = end + 2;
        continue;
      }
      if (hashComments && ch === "#") {
        pushToken(tokens, "comment", line.slice(i));
        break;
      }
      if (dashComments && ch === "-" && next === "-") {
        pushToken(tokens, "comment", line.slice(i));
        break;
      }

      // Strings
      if (ch === '"' || ch === "'" || ch === "`") {
        // Avoid treating Rust lifetime `'a` as an unclosed string literal.
        if (
          langId === "rust" &&
          ch === "'" &&
          isIdentStart(next) &&
          line[i + 2] !== "'"
        ) {
          let end = i + 2;
          while (end < line.length && isIdentPart(line[end])) end += 1;
          pushToken(tokens, "type", line.slice(i, end));
          i = end;
          continue;
        }
        let end = i + 1;
        while (end < line.length) {
          if (line[end] === "\\") {
            end += 2;
            continue;
          }
          if (line[end] === ch) {
            end += 1;
            break;
          }
          end += 1;
        }
        pushToken(tokens, "string", line.slice(i, end));
        i = end;
        continue;
      }

      // Numbers
      if (isDigit(ch)) {
        let end = i + 1;
        while (end < line.length && /[0-9a-fA-FxXoObB._]/.test(line[end])) {
          end += 1;
        }
        pushToken(tokens, "number", line.slice(i, end));
        i = end;
        continue;
      }

      // Shell variables / decorators / attributes
      if ((langId === "bash" && ch === "$") || ((langId === "python" || langId === "typescript" || langId === "swift") && ch === "@")) {
        let end = i + 1;
        while (end < line.length && /[A-Za-z0-9_{}.]/.test(line[end])) end += 1;
        if (end > i + 1) {
          pushToken(tokens, "property", line.slice(i, end));
          i = end;
          continue;
        }
      }

      // Identifiers, keywords, types, function calls
      if (isIdentStart(ch)) {
        let end = i + 1;
        while (end < line.length && isIdentPart(line[end])) end += 1;
        const word = line.slice(i, end);
        const lookup = caseInsensitiveKeywords ? word.toLowerCase() : word;
        if (keywords?.has(lookup)) {
          pushToken(tokens, "keyword", word);
        } else if (line[end] === "(" || (langId === "rust" && line[end] === "!")) {
          pushToken(tokens, "function", word);
        } else if (
          word.length > 1 &&
          word[0] >= "A" &&
          word[0] <= "Z" &&
          /[a-z]/.test(word)
        ) {
          pushToken(tokens, "type", word);
        } else if (langId === "css" && line[end] === ":") {
          pushToken(tokens, "property", word);
        } else {
          pushToken(tokens, "plain", word);
        }
        i = end;
        continue;
      }

      if ("+-*/%=<>!&|^~?:".includes(ch)) {
        pushToken(tokens, "operator", ch);
        i += 1;
        continue;
      }

      if ("()[]{}.,;".includes(ch)) {
        pushToken(tokens, "punctuation", ch);
        i += 1;
        continue;
      }

      pushToken(tokens, "plain", ch);
      i += 1;
    }

    out.push(tokens);
  }

  return out;
}

function tokenizeByLanguage(code: string, language: NormalizedLanguage): HighlightedCode {
  const rawLines = splitCodeLines(code);
  if (language.id === "text" || code.length > MAX_HIGHLIGHT_CHARS) {
    return {
      language,
      lines: rawLines.map((line) => (line ? [{ kind: "plain", text: line }] : [])),
      lineCount: rawLines.length,
    };
  }

  let lines: HighlightToken[][];
  switch (language.id) {
    case "diff":
      lines = tokenizeDiff(rawLines);
      break;
    case "json":
      lines = tokenizeJson(rawLines);
      break;
    case "yaml":
      lines = tokenizeYamlOrToml(rawLines, false);
      break;
    case "toml":
      lines = tokenizeYamlOrToml(rawLines, true);
      break;
    case "html":
      lines = tokenizeHtml(rawLines);
      break;
    case "markdown":
      lines = rawLines.map((line) => {
        if (/^#{1,6}\s/.test(line)) return [{ kind: "keyword", text: line }];
        if (/^\s*([-*+]|\d+\.)\s/.test(line)) return [{ kind: "property", text: line }];
        if (line.startsWith(">")) return [{ kind: "comment", text: line }];
        return line ? [{ kind: "plain", text: line }] : [];
      });
      break;
    default:
      lines = tokenizeGenericCode(rawLines, language.id);
      break;
  }

  return {
    language,
    lines,
    lineCount: rawLines.length,
  };
}

export function highlightCodeCached(
  code: string,
  rawLanguage?: string | null,
): HighlightedCode {
  const language = normalizeCodeLanguage(rawLanguage);
  const key = `${language.id}|${fastHash(code)}`;
  const cached = highlightCache.get(key);
  if (cached && cached.langId === language.id && cached.code === code) {
    highlightCache.delete(key);
    highlightCache.set(key, cached);
    return cached.result;
  }

  const result = tokenizeByLanguage(code, language);
  if (highlightCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = highlightCache.keys().next().value;
    if (oldest !== undefined) {
      highlightCache.delete(oldest);
    }
  }
  highlightCache.set(key, { langId: language.id, code, result });
  return result;
}

export function clearHighlightCacheForTest(): void {
  highlightCache.clear();
}

export function highlightCacheSizeForTest(): number {
  return highlightCache.size;
}

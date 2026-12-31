import type { ReplayTurn } from "./owner";

/** Removes trailing blanks in linear time; `/[ \t\n]+$/` is quadratic on long inner runs. */
export function trimTrailingBlanks(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === " " || text[end - 1] === "\t" || text[end - 1] === "\n")) {
    end -= 1;
  }
  return text.slice(0, end);
}

export function stripAnsi(text: string): string {
  if (!text.includes("\x1b")) return text;
  // A capture can end inside an escape sequence, so every form also consumes a
  // truncated sequence at the end of the text. String payloads (OSC, DCS, SOS,
  // PM, APC) run until BEL or ST; an ESC that is not ST is payload, not text.
  return text
    .replace(/\x1b[\]PX^_](?:[^\x1b\x07]|\x1b(?!\\))*(?:\x07|\x1b\\|$)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*(?:[@-~]|$)/g, "") // CSI
    .replace(/\x1b(?:[ -/]*[0-~]|$)/g, ""); // charset, 2-byte, and lone ESC
}

// Strong unambiguous user prompt prefixes used across agy, claude, codex, opencode, pi, copilot.
const STRONG_PROMPT_RE = /^\s*(?:❯|›|You:|User:|Human:)\s+(.+)$/;
// Bare ASCII `>` prompt (used by some simple TUI harnesses, but also Markdown blockquotes).
const BARE_GT_PROMPT_RE = /^>\s+(.+)$/;
// Boxed TUI prompt line (e.g. `│ > Fix the bug │`, `┃ ❯ Explain this ┃`).
// Exclude box-border chars from the captured text so empty boxed composers (`│ > │`) never match.
const BOXED_PROMPT_RE = /^\s*[│┃]\s*(?:❯|›|>|You:|User:|Human:)\s+([^\s│┃][^│┃]*?)\s*(?:[│┃]\s*)?$/;
// Continuation line inside a boxed TUI prompt (`│   wrapped text │`).
const BOXED_CONTINUATION_RE = /^\s*[│┃]\s{2,}([^\s│┃][^│┃]*?)\s*(?:[│┃]\s*)?$/;
// Markdown code fence opener/closer (``` or ~~~).
const CODE_FENCE_RE = /^\s*(`{3,}|~{3,})/;

// Decorative TUI composer box borders & horizontal rules.
const BOX_BORDER_LINE_RE = /^\s*(?:[╭┌├╰└][─━═]{3,}[╮┐┤╯┘]?|[─━═]{8,})\s*$/;
// Empty composer cursor line at the bottom of TUI panes (`❯`, `›`, `>`, `│ > │`, `│   │`).
const EMPTY_COMPOSER_LINE_RE = /^\s*(?:[❯›>]\s*|[│┃]\s*(?:[❯›>]\s*)?[│┃]?)\s*$/;
// Trailing TUI status/shortcut footer hints & live thinking spinners.
const TRAILING_CHROME_LINE_RE =
  /^\s*(?:\?\s+for\s+shortcuts\b.*|(?:shift\+tab|alt\+\w+|ctrl\+\w+)\s+to\s+\w+.*|esc\s+to\s+(?:interrupt|cancel|stop)\b.*|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✻✽✶✳✢]\s+.*(?:\b(?:thinking|working|pondering|generating|running)\b|…|\.\.\.|esc\s+to\s+interrupt).*)$/i;

function isTrailingComposerNoise(line: string): boolean {
  const trimmed = line.trimEnd();
  if (trimmed === "") return true;
  return (
    BOX_BORDER_LINE_RE.test(trimmed) ||
    EMPTY_COMPOSER_LINE_RE.test(trimmed) ||
    TRAILING_CHROME_LINE_RE.test(trimmed)
  );
}

function stripTrailingNoiseLines(lines: string[]): string[] {
  let end = lines.length;
  while (end > 0 && isTrailingComposerNoise(lines[end - 1]!)) {
    end -= 1;
  }
  return end === lines.length ? lines : lines.slice(0, end);
}

/**
 * Marks the lines that belong to a closed Markdown code block. A fence that never
 * closes is ignored: a capture can start or end part-way through a block, and
 * treating the rest of the screen as code would hide every later prompt.
 */
function fencedLines(lines: string[]): boolean[] {
  const inside = new Array<boolean>(lines.length).fill(false);
  for (let start = 0; start < lines.length; start += 1) {
    const startLine = lines[start]!;
    if (!startLine.includes("```") && !startLine.includes("~~~")) continue;
    const open = CODE_FENCE_RE.exec(startLine);
    if (!open) continue;
    const fence = open[1]!;
    // CommonMark §4.5: backtick info strings cannot contain backticks, so
    // single-line ```inline``` spans never open a code block.
    if (fence[0] === "`" && startLine.slice(open[0].length).includes("`")) continue;
    for (let end = start + 1; end < lines.length; end += 1) {
      const endLine = lines[end]!;
      if (!endLine.includes(fence[0]!)) continue;
      const close = CODE_FENCE_RE.exec(endLine);
      if (!close || close[1]![0] !== fence[0] || close[1]!.length < fence.length) continue;
      if (!/^\s*[`~]+\s*$/.test(endLine)) continue;
      inside.fill(true, start, end + 1);
      start = end;
      break;
    }
  }
  return inside;
}

function matchPromptLine(
  trimmedEnd: string,
  allowBareGt: boolean,
): { text: string; boxed: boolean } | null {
  const boxed = BOXED_PROMPT_RE.exec(trimmedEnd);
  if (boxed) {
    const text = boxed[1]!.trim();
    if (text !== "") return { text, boxed: true };
  }
  const strong = STRONG_PROMPT_RE.exec(trimmedEnd);
  if (strong) {
    return { text: strong[1]!.trim(), boxed: false };
  }
  if (allowBareGt) {
    const bare = BARE_GT_PROMPT_RE.exec(trimmedEnd);
    if (bare) {
      return { text: bare[1]!.trim(), boxed: false };
    }
  }
  return null;
}

export function parseTerminalCaptureToHistory(rawText: string): {
  history: ReplayTurn[];
  trailingUserPrompt: string | null;
} {
  const stripped = stripAnsi(rawText);
  const normalized = stripped.includes("\r") ? stripped.replace(/\r\n?/g, "\n") : stripped;
  const cleaned = trimTrailingBlanks(normalized);
  if (!cleaned.trim()) {
    return { history: [], trailingUserPrompt: null };
  }

  const rawLines = cleaned.split("\n");

  // Pass 1: Determine outside fenced code blocks whether strong/boxed prompt
  // markers exist, or if bare `> ` is the capture's prompt convention.
  let hasStrongOrBoxedPrompt = false;
  let hasBareGtPrompt = false;
  const inFence = fencedLines(rawLines);
  for (const [index, line] of rawLines.entries()) {
    if (inFence[index]) continue;
    const t = line.trimEnd();
    if (BOXED_PROMPT_RE.test(t) || STRONG_PROMPT_RE.test(t)) {
      hasStrongOrBoxedPrompt = true;
      break;
    }
    if (BARE_GT_PROMPT_RE.test(t)) {
      hasBareGtPrompt = true;
    }
  }

  if (!hasStrongOrBoxedPrompt && !hasBareGtPrompt) {
    return {
      history: [{ prompt: "(terminal)", reply: cleaned }],
      trailingUserPrompt: null,
    };
  }

  // When a transcript uses strong/boxed markers (`❯`, `›`, `You:`, `User:`, `Human:`,
  // or `│ > ... │`), bare `> ...` lines inside replies are Markdown blockquotes.
  const allowBareGt = !hasStrongOrBoxedPrompt;
  const lines = stripTrailingNoiseLines(rawLines);

  const history: ReplayTurn[] = [];
  let currentPrompt: string | null = null;
  let inBoxedPrompt = false;
  let replyLines: string[] = [];

  const flushTurn = () => {
    if (currentPrompt !== null) {
      const cleanedReply = stripTrailingNoiseLines(replyLines).join("\n").trim();
      history.push({
        prompt: currentPrompt,
        reply: cleanedReply,
      });
      currentPrompt = null;
      inBoxedPrompt = false;
      replyLines = [];
    }
  };

  // `lines` is a prefix of `rawLines`, so the fence marks line up by index.
  for (const [index, line] of lines.entries()) {
    const trimmedEnd = line.trimEnd();

    if (!inFence[index]) {
      if (inBoxedPrompt) {
        if (BOX_BORDER_LINE_RE.test(trimmedEnd)) {
          inBoxedPrompt = false;
          continue;
        }
        const cont = BOXED_CONTINUATION_RE.exec(trimmedEnd);
        if (cont && currentPrompt !== null && !matchPromptLine(trimmedEnd, allowBareGt)) {
          const extra = cont[1]!.trim();
          if (extra !== "") {
            currentPrompt = `${currentPrompt}\n${extra}`;
          }
          continue;
        }
        inBoxedPrompt = false;
      }

      const promptMatch = matchPromptLine(trimmedEnd, allowBareGt);
      if (promptMatch) {
        // Drop a box top border immediately preceding a boxed user prompt.
        if (
          promptMatch.boxed &&
          replyLines.length > 0 &&
          BOX_BORDER_LINE_RE.test(replyLines[replyLines.length - 1]!.trimEnd())
        ) {
          replyLines.pop();
        }
        flushTurn();
        currentPrompt = promptMatch.text;
        inBoxedPrompt = promptMatch.boxed;
        continue;
      }
    }

    if (currentPrompt !== null) {
      // Reply lines are kept verbatim so Markdown lists and formatting survive.
      replyLines.push(line);
    }
  }

  const trailingReply = stripTrailingNoiseLines(replyLines).join("\n").trim();
  if (currentPrompt !== null && trailingReply === "") {
    return { history, trailingUserPrompt: currentPrompt };
  }
  flushTurn();
  return { history, trailingUserPrompt: null };
}

/** Normalizes line endings and strips C0/DEL/C1 control characters in a single regex pass. */
export function sanitizeMirrorText(text: string): string {
  const clean = text
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
  return trimTrailingBlanks(clean);
}

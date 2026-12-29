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
  // A capture can end inside an escape sequence, so every form also consumes a
  // truncated sequence at the end of the text. String payloads (OSC, DCS, SOS,
  // PM, APC) run until BEL or ST; an ESC that is not ST is payload, not text.
  return text
    .replace(/\x1b[\]PX^_](?:[^\x1b\x07]|\x1b(?!\\))*(?:\x07|\x1b\\|$)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*(?:[@-~]|$)/g, "") // CSI
    .replace(/\x1b(?:[ -/]*[0-~]|$)/g, ""); // charset, 2-byte, and lone ESC
}

const PROMPT_LINE_RE = /^(?:❯|›|>|You:|User:)\s+(.+)$/;

export function parseTerminalCaptureToHistory(rawText: string): {
  history: ReplayTurn[];
  trailingUserPrompt: string | null;
} {
  const cleaned = trimTrailingBlanks(
    stripAnsi(rawText).replace(/\r\n?/g, "\n"),
  );
  if (!cleaned.trim()) {
    return { history: [], trailingUserPrompt: null };
  }

  const lines = cleaned.split("\n");
  const hasPromptMarker = lines.some((line) => PROMPT_LINE_RE.test(line.trimEnd()));
  if (!hasPromptMarker) {
    return {
      history: [{ prompt: "(terminal)", reply: cleaned }],
      trailingUserPrompt: null,
    };
  }

  const history: ReplayTurn[] = [];
  let currentPrompt: string | null = null;
  let replyLines: string[] = [];

  const flushTurn = () => {
    if (currentPrompt !== null) {
      history.push({
        prompt: currentPrompt,
        reply: replyLines.join("\n").trim(),
      });
      currentPrompt = null;
      replyLines = [];
    }
  };

  for (const line of lines) {
    const match = PROMPT_LINE_RE.exec(line.trimEnd());
    if (match) {
      flushTurn();
      currentPrompt = match[1].trim();
    } else if (currentPrompt !== null) {
      replyLines.push(line);
    }
  }

  const trailingReply = replyLines.join("\n").trim();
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

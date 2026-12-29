import type { CompletedTurn, RichEntry } from "@/api/types";
import { computeLineDiff, formatUnifiedDiffText } from "@/lib/diff-cache";

export interface TranscriptExportOptions {
  session?: string | null;
  includeThoughts?: boolean;
  exportedAt?: Date;
}

function formatRichEntryMarkdown(
  entry: RichEntry,
  includeThoughts: boolean,
): string | null {
  if (entry.source === "thought" && !includeThoughts) {
    return null;
  }

  const parts: string[] = [];
  const prefix = entry.source === "thought" ? "> *Thinking:* " : "";

  if (entry.notice) {
    parts.push(`> **Notice:** ${entry.notice}`);
  }

  if (entry.content) {
    const block = entry.content;
    if (block.type === "text" && typeof block.text === "string") {
      const text = block.text.trim();
      if (text) {
        parts.push(
          prefix
            ? text
                .split("\n")
                .map((line) => (line ? `> ${line}` : ">"))
                .join("\n")
                .replace(/^> /, prefix)
            : text,
        );
      }
    } else if (block.type === "resource_link" && typeof block.uri === "string") {
      const label =
        typeof block.name === "string" && block.name.trim()
          ? block.name.trim()
          : block.uri;
      parts.push(`- Resource: [${label}](${block.uri})`);
    } else if (block.type === "resource") {
      const uri =
        typeof block.resource === "object" &&
        block.resource !== null &&
        "uri" in block.resource &&
        typeof block.resource.uri === "string"
          ? block.resource.uri
          : typeof block.uri === "string"
            ? block.uri
            : "embedded resource";
      const text =
        typeof block.resource === "object" &&
        block.resource !== null &&
        "text" in block.resource &&
        typeof block.resource.text === "string"
          ? block.resource.text
          : typeof block.text === "string"
            ? block.text
            : "";
      parts.push(
        text
          ? `**Resource:** \`${uri}\`\n\n\`\`\`\n${text.trimEnd()}\n\`\`\``
          : `- Resource: \`${uri}\``,
      );
    } else if (block.type === "image") {
      const mime =
        typeof block.mimeType === "string" ? block.mimeType : "image";
      parts.push(`*[Image attachment (${mime})]*`);
    }
  }

  if (entry.tool_content?.type === "diff") {
    const path = entry.tool_content.path;
    const diff = computeLineDiff(
      entry.tool_content.oldText ?? "",
      entry.tool_content.newText ?? "",
    );
    const unified = formatUnifiedDiffText(diff, path);
    parts.push(`\`\`\`diff\n${unified}\n\`\`\``);
  }

  return parts.length > 0 ? parts.join("\n\n") : null;
}

function formatRichList(
  entries: RichEntry[] | undefined,
  includeThoughts: boolean,
): string[] {
  if (!entries?.length) return [];
  const out: string[] = [];
  for (const entry of entries) {
    const formatted = formatRichEntryMarkdown(entry, includeThoughts);
    if (formatted) out.push(formatted);
  }
  return out;
}

export function formatTranscriptMarkdown(
  turns: CompletedTurn[],
  options: TranscriptExportOptions = {},
): string {
  const {
    session,
    includeThoughts = false,
    exportedAt = new Date(),
  } = options;

  const lines: string[] = [
    session ? `# Rex Chat Transcript — ${session}` : "# Rex Chat Transcript",
    "",
    `_Exported ${exportedAt.toISOString()} · ${turns.length} turn${turns.length === 1 ? "" : "s"}_`,
  ];

  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i];
    const promptParts: string[] = [];
    if (turn.prompt?.trim()) {
      promptParts.push(turn.prompt.trim());
    }
    promptParts.push(...formatRichList(turn.content?.prompt, false));

    const replyParts = formatRichList(turn.content?.reply, includeThoughts);
    if (replyParts.length === 0 && turn.reply?.trim()) {
      replyParts.push(turn.reply.trim());
    }

    if (promptParts.length === 0 && replyParts.length === 0) {
      continue;
    }

    lines.push("", "---", "", `## Turn ${i + 1}`);
    if (promptParts.length > 0) {
      lines.push("", "### User", "", promptParts.join("\n\n"));
    }
    if (replyParts.length > 0) {
      lines.push("", "### Assistant", "", replyParts.join("\n\n"));
    }
  }

  return `${lines.join("\n")}\n`;
}

export function sanitizeExportFilename(session?: string | null): string {
  const base = (session ?? "rex-chat")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${base || "rex-chat"}-transcript.md`;
}

export function downloadMarkdownFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

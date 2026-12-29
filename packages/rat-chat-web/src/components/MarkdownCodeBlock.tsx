import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  highlightCodeCached,
  type HighlightTokenKind,
} from "@/lib/code-highlight";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  FileCode2Icon,
  HashIcon,
  TerminalIcon,
  WrapTextIcon,
} from "lucide-react";
import {
  createContext,
  isValidElement,
  memo,
  type ReactNode,
  useContext,
  useMemo,
  useState,
} from "react";
import { CopyButton } from "./CopyButton";
import { formatByteSize } from "./tool-block-state";

export interface CodeBlockPrefs {
  wordWrap: boolean;
  lineNumbers: boolean;
}

export const DEFAULT_CODE_BLOCK_PREFS: CodeBlockPrefs = {
  wordWrap: false,
  lineNumbers: true,
};

export const CodeBlockPrefsContext = createContext<CodeBlockPrefs>(
  DEFAULT_CODE_BLOCK_PREFS,
);

export const CODE_COLLAPSE_MIN_LINES = 14;
const COLLAPSED_PREVIEW_LINES = 5;

const TOKEN_CLASS: Record<HighlightTokenKind, string> = {
  plain: "",
  keyword: "rat-tok-kw",
  string: "rat-tok-str",
  number: "rat-tok-num",
  comment: "rat-tok-com",
  type: "rat-tok-type",
  function: "rat-tok-fn",
  property: "rat-tok-prop",
  operator: "rat-tok-op",
  punctuation: "rat-tok-punc",
  add: "rat-tok-add",
  remove: "rat-tok-del",
  hunk: "rat-tok-hunk",
};

function flattenReactText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(flattenReactText).join("");
  }
  if (isValidElement(node)) {
    const props = node.props as { children?: ReactNode } | null;
    if (props && "children" in props) {
      return flattenReactText(props.children);
    }
  }
  return "";
}

export interface ExtractedCodeBlock {
  code: string;
  language?: string;
}

export function extractCodeBlockProps(children: ReactNode): ExtractedCodeBlock {
  let target: ReactNode = children;
  if (Array.isArray(children)) {
    const firstElement = children.find((child) => isValidElement(child));
    if (firstElement) {
      target = firstElement;
    }
  }

  let language: string | undefined;
  if (isValidElement(target)) {
    const props = target.props as {
      className?: string;
      children?: ReactNode;
    } | null;
    const className = typeof props?.className === "string" ? props.className : "";
    const langMatch = className.match(/language-([^\s]+)/);
    if (langMatch?.[1]) {
      language = langMatch[1];
    }
    const raw = flattenReactText(props?.children);
    return {
      code: raw.endsWith("\n") ? raw.slice(0, -1) : raw,
      language,
    };
  }

  const raw = flattenReactText(children);
  return {
    code: raw.endsWith("\n") ? raw.slice(0, -1) : raw,
    language,
  };
}

export interface MarkdownCodeBlockProps {
  code: string;
  language?: string;
}

export const MarkdownCodeBlock = memo(function MarkdownCodeBlock({
  code,
  language,
}: MarkdownCodeBlockProps) {
  const globalPrefs = useContext(CodeBlockPrefsContext);
  const [wrapOverride, setWrapOverride] = useState<boolean | null>(null);
  const [lineNumOverride, setLineNumOverride] = useState<boolean | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  const wrapped = wrapOverride ?? globalPrefs.wordWrap;
  const showLineNumbers = lineNumOverride ?? globalPrefs.lineNumbers;

  const highlighted = useMemo(
    () => highlightCodeCached(code, language),
    [code, language],
  );
  const byteSize = useMemo(() => new TextEncoder().encode(code).length, [code]);
  const canCollapse = highlighted.lineCount >= CODE_COLLAPSE_MIN_LINES;
  const isShell = highlighted.language.id === "bash";
  const visibleLines =
    collapsed && canCollapse
      ? highlighted.lines.slice(0, COLLAPSED_PREVIEW_LINES)
      : highlighted.lines;
  const gutterWidthClass =
    highlighted.lineCount >= 1000
      ? "w-10"
      : highlighted.lineCount >= 100
        ? "w-8"
        : "w-7";

  return (
    <div
      className="rat-glass-surface not-prose my-3 w-full overflow-hidden rounded-lg border border-border/80"
      data-code-block="true"
      data-language={highlighted.language.id}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/45 px-2.5 py-1.5 text-[11px] text-muted-foreground">
        <div className="flex min-w-0 items-center gap-1.5">
          {isShell ? (
            <TerminalIcon className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <FileCode2Icon className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate font-mono text-[11px] font-medium text-foreground/90">
            {highlighted.language.label}
          </span>
          <Badge
            className="rounded px-1.5 py-0 font-mono text-[10px] font-normal"
            variant="secondary"
          >
            {highlighted.lineCount}{" "}
            {highlighted.lineCount === 1 ? "line" : "lines"}
          </Badge>
          {byteSize >= 1024 && (
            <Badge
              className="hidden sm:inline-flex rounded px-1.5 py-0 font-mono text-[10px] font-normal"
              variant="outline"
            >
              {formatByteSize(byteSize)}
            </Badge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {canCollapse && (
            <Button
              aria-label={collapsed ? "Expand code block" : "Collapse code block"}
              aria-pressed={collapsed}
              className="size-6 rounded"
              onClick={() => setCollapsed((prev) => !prev)}
              size="icon"
              title={collapsed ? "Expand code block" : "Collapse code block"}
              type="button"
              variant={collapsed ? "secondary" : "ghost"}
            >
              {collapsed ? (
                <ChevronDownIcon className="size-3.5" />
              ) : (
                <ChevronUpIcon className="size-3.5" />
              )}
            </Button>
          )}
          <Button
            aria-label={showLineNumbers ? "Hide line numbers" : "Show line numbers"}
            aria-pressed={showLineNumbers}
            className="size-6 rounded"
            onClick={() => setLineNumOverride(!showLineNumbers)}
            size="icon"
            title={showLineNumbers ? "Hide line numbers" : "Show line numbers"}
            type="button"
            variant={showLineNumbers ? "secondary" : "ghost"}
          >
            <HashIcon className="size-3" />
          </Button>
          <Button
            aria-label={wrapped ? "Disable word wrap" : "Enable word wrap"}
            aria-pressed={wrapped}
            className="size-6 rounded"
            onClick={() => setWrapOverride(!wrapped)}
            size="icon"
            title={wrapped ? "Word wrap: on (w)" : "Word wrap: off (w)"}
            type="button"
            variant={wrapped ? "secondary" : "ghost"}
          >
            <WrapTextIcon className="size-3.5" />
          </Button>
          <CopyButton label="Copy code" text={code} />
        </div>
      </div>

      <div
        className={`relative max-h-[32rem] bg-background/55 font-mono text-xs leading-[1.55] ${
          wrapped ? "overflow-y-auto overflow-x-hidden" : "overflow-auto"
        }`}
      >
        <pre className="m-0 bg-transparent p-0">
          <code className="block py-2.5">
            {visibleLines.map((tokens, lineIdx) => (
              <div
                className={`flex px-3 ${
                  tokens[0]?.kind === "add"
                    ? "bg-emerald-500/10"
                    : tokens[0]?.kind === "remove"
                      ? "bg-rose-500/10"
                      : ""
                }`}
                key={lineIdx}
              >
                {showLineNumbers && (
                  <span
                    aria-hidden="true"
                    className={`${gutterWidthClass} shrink-0 select-none pr-3 text-right text-[11px] text-muted-foreground/50`}
                  >
                    {lineIdx + 1}
                  </span>
                )}
                <span
                  className={
                    wrapped
                      ? "min-w-0 flex-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
                      : "min-w-0 flex-1 whitespace-pre"
                  }
                >
                  {tokens.length === 0
                    ? " "
                    : tokens.map((token, tokIdx) =>
                        token.kind === "plain" ? (
                          token.text
                        ) : (
                          <span className={TOKEN_CLASS[token.kind]} key={tokIdx}>
                            {token.text}
                          </span>
                        ),
                      )}
                </span>
              </div>
            ))}
          </code>
        </pre>

        {collapsed && canCollapse && (
          <button
            className="flex w-full items-center justify-center gap-1.5 border-t border-border/50 bg-muted/50 py-1.5 font-sans text-[11px] font-medium text-muted-foreground hover:bg-muted/80 hover:text-foreground transition-colors cursor-pointer"
            onClick={() => setCollapsed(false)}
            type="button"
          >
            <ChevronDownIcon className="size-3" />
            <span>
              Show all {highlighted.lineCount} lines (
              {highlighted.lineCount - COLLAPSED_PREVIEW_LINES} hidden)
            </span>
          </button>
        )}
      </div>
    </div>
  );
});

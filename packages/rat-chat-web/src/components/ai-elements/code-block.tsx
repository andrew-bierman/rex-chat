"use client";

import { Button } from "@/components/ui/button";
import {
  highlightCodeCached,
  type HighlightTokenKind,
} from "@/lib/code-highlight";
import { cn } from "@/lib/utils";
import { CheckIcon, ChevronDownIcon, ChevronUpIcon, CopyIcon } from "lucide-react";
import {
  type ComponentProps,
  createContext,
  type HTMLAttributes,
  memo,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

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

const MAX_JSON_DETECT_CHARS = 128 * 1024;

export interface FormattedToolPayload {
  code: string;
  language: string;
}

/**
 * Infers a lightweight highlight language for tool inputs/outputs without
 * pulling external WASM/grammar runtimes. Recognizes JSON objects/arrays and
 * unified diffs, falling back to plain monospace text for shell output & logs.
 */
export function inferToolCodeLanguage(code: string, preferred?: string): string {
  const hint = preferred?.trim();
  if (hint && hint.toLowerCase() !== "auto") {
    return hint;
  }
  const trimmed = code.trim();
  if (!trimmed) return "text";

  const first = trimmed.charCodeAt(0);
  const last = trimmed.charCodeAt(trimmed.length - 1);
  if (
    trimmed.length <= MAX_JSON_DETECT_CHARS &&
    ((first === 123 && last === 125) || (first === 91 && last === 93))
  ) {
    try {
      JSON.parse(trimmed);
      return "json";
    } catch {
      // Not valid JSON; fall through to diff/text detection.
    }
  }

  if (
    trimmed.startsWith("diff --git ") ||
    trimmed.startsWith("@@ ") ||
    (trimmed.startsWith("--- ") && trimmed.includes("\n+++ "))
  ) {
    return "diff";
  }

  return "text";
}

/**
 * Safely formats arbitrary tool inputs or outputs into displayable code +
 * inferred syntax language, tolerating BigInt values and circular objects.
 */
export function formatToolPayload(value: unknown): FormattedToolPayload {
  if (typeof value === "string") {
    return {
      code: value,
      language: inferToolCodeLanguage(value),
    };
  }
  if (value !== null && typeof value === "object") {
    try {
      const serialized = JSON.stringify(value, null, 2);
      if (serialized !== undefined) {
        return { code: serialized, language: "json" };
      }
    } catch {
      // Circular reference or BigInt — fall back safely.
    }
    return { code: String(value), language: "text" };
  }
  return {
    code: value === undefined ? "" : String(value),
    language: "text",
  };
}

export type CodeBlockProps = HTMLAttributes<HTMLDivElement> & {
  code: string;
  language?: string;
  showLineNumbers?: boolean;
  /** Collapse blocks taller than this many lines with an inline expand toggle. */
  maxCollapsedLines?: number;
};

type CodeBlockContextType = {
  code: string;
};

const CodeBlockContext = createContext<CodeBlockContextType>({
  code: "",
});

export const CodeBlock = memo(function CodeBlock({
  code,
  language = "text",
  showLineNumbers = false,
  maxCollapsedLines,
  className,
  children,
  ...props
}: CodeBlockProps) {
  const [expanded, setExpanded] = useState(false);

  const highlighted = useMemo(
    () => highlightCodeCached(code, language),
    [code, language],
  );
  const contextValue = useMemo(() => ({ code }), [code]);

  const totalLines = highlighted.lineCount;
  const canCollapse =
    maxCollapsedLines !== undefined &&
    maxCollapsedLines > 0 &&
    totalLines > maxCollapsedLines;
  const isCollapsed = canCollapse && !expanded;
  const visibleLines = isCollapsed
    ? highlighted.lines.slice(0, maxCollapsedLines)
    : highlighted.lines;
  const hiddenLineCount = isCollapsed ? totalLines - visibleLines.length : 0;

  return (
    <CodeBlockContext.Provider value={contextValue}>
      <div
        className={cn(
          "group relative w-full overflow-hidden rounded-md border bg-background text-foreground",
          className,
        )}
        data-code-language={highlighted.language.id}
        {...props}
      >
        <div className="relative">
          <div className="overflow-x-auto">
            <pre className="m-0 bg-background py-3 font-mono text-xs leading-relaxed text-foreground">
              <code className="block">
                {visibleLines.map((tokens, lineIdx) => (
                  <span
                    className={cn(
                      "block px-3",
                      tokens[0]?.kind === "add" && "bg-emerald-500/10",
                      tokens[0]?.kind === "remove" && "bg-rose-500/10",
                    )}
                    key={lineIdx}
                  >
                    {showLineNumbers && (
                      <span
                        aria-hidden="true"
                        className="mr-4 inline-block min-w-8 select-none text-right text-muted-foreground/60"
                      >
                        {lineIdx + 1}
                      </span>
                    )}
                    {tokens.length === 0
                      ? " "
                      : tokens.map((tok, tokIdx) =>
                          tok.kind === "plain" ? (
                            tok.text
                          ) : (
                            <span className={TOKEN_CLASS[tok.kind]} key={tokIdx}>
                              {tok.text}
                            </span>
                          ),
                        )}
                  </span>
                ))}
              </code>
            </pre>
          </div>
          {children && (
            <div className="absolute top-2 right-2 flex items-center gap-1">
              {children}
            </div>
          )}
        </div>
        {canCollapse && (
          <button
            className="flex w-full items-center justify-center gap-1.5 border-t border-border/50 bg-muted/30 px-3 py-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
            onClick={() => setExpanded((prev) => !prev)}
            type="button"
          >
            {isCollapsed ? (
              <>
                <ChevronDownIcon className="size-3" />
                Show all {totalLines} lines (+{hiddenLineCount} hidden)
              </>
            ) : (
              <>
                <ChevronUpIcon className="size-3" />
                Show fewer lines
              </>
            )}
          </button>
        )}
      </div>
    </CodeBlockContext.Provider>
  );
});

export type CodeBlockCopyButtonProps = ComponentProps<typeof Button> & {
  onCopy?: () => void;
  onError?: (error: Error) => void;
  timeout?: number;
};

export const CodeBlockCopyButton = ({
  onCopy,
  onError,
  timeout = 2000,
  children,
  className,
  ...props
}: CodeBlockCopyButtonProps) => {
  const [isCopied, setIsCopied] = useState(false);
  const { code } = useContext(CodeBlockContext);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  const copyToClipboard = async () => {
    if (typeof window === "undefined" || !navigator?.clipboard?.writeText) {
      onError?.(new Error("Clipboard API not available"));
      return;
    }

    try {
      await navigator.clipboard.writeText(code);
      setIsCopied(true);
      onCopy?.();
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setIsCopied(false);
      }, timeout);
    } catch (error) {
      onError?.(error as Error);
    }
  };

  const Icon = isCopied ? CheckIcon : CopyIcon;

  return (
    <Button
      aria-label={isCopied ? "Copied" : "Copy code"}
      className={cn(
        "size-7 shrink-0 rounded-md bg-background/80 text-muted-foreground backdrop-blur-sm hover:text-foreground",
        className,
      )}
      onClick={copyToClipboard}
      size="icon"
      title={isCopied ? "Copied!" : "Copy"}
      type="button"
      variant="ghost"
      {...props}
    >
      {children ?? <Icon className={cn("size-3.5", isCopied && "text-emerald-500")} />}
    </Button>
  );
};

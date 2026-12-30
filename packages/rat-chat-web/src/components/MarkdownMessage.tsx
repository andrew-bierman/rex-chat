import { MessageResponse } from "@/components/ai-elements/message";
import { CheckIcon, CopyIcon } from "lucide-react";
import {
  type AnchorHTMLAttributes,
  type HTMLAttributes,
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { extractCodeBlockProps, MarkdownCodeBlock } from "./MarkdownCodeBlock";

const InertUriLink = memo(function InertUriLink({
  href,
  children,
}: AnchorHTMLAttributes<HTMLAnchorElement>) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const uri = href ?? "";

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(() => {
    if (!uri || typeof navigator === "undefined" || !navigator.clipboard) return;
    void navigator.clipboard
      .writeText(uri)
      .then(() => {
        setCopied(true);
        if (copyTimerRef.current !== null) {
          clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null;
          setCopied(false);
        }, 1500);
      })
      .catch(() => {
        // Ignore clipboard write rejections in restricted contexts.
      });
  }, [uri]);

  return (
    <button
      aria-label={
        uri
          ? copied
            ? `Copied URI: ${uri}`
            : `Copy URI: ${uri}`
          : "Inert reference"
      }
      className="inline-flex items-center gap-1 rounded bg-muted/80 px-1.5 py-0.5 font-mono text-[11px] text-primary hover:bg-muted transition-colors align-baseline cursor-pointer"
      onClick={handleCopy}
      title={uri ? `Copy URI: ${uri}` : "Inert reference"}
      type="button"
    >
      <span>{children}</span>
      {uri && (
        <span className="text-muted-foreground">({uri})</span>
      )}
      {copied ? (
        <CheckIcon aria-hidden="true" className="size-3 text-emerald-500 shrink-0" />
      ) : (
        <CopyIcon aria-hidden="true" className="size-3 text-muted-foreground shrink-0" />
      )}
    </button>
  );
});

const MarkdownPre = memo(function MarkdownPre({
  children,
}: HTMLAttributes<HTMLPreElement>) {
  const { code, language } = extractCodeBlockProps(children);
  return <MarkdownCodeBlock code={code} language={language} />;
});

const MarkdownInlineCode = memo(function MarkdownInlineCode({
  className,
  children,
}: HTMLAttributes<HTMLElement>) {
  return (
    <code
      className={`rounded bg-muted/85 px-1.5 py-0.5 font-mono text-[0.85em] text-foreground ${className ?? ""}`}
    >
      {children}
    </code>
  );
});

const MARKDOWN_COMPONENTS = {
  a: InertUriLink,
  pre: MarkdownPre,
  code: MarkdownInlineCode,
};

export interface MarkdownMessageProps {
  text: string;
  className?: string;
}

export const MarkdownMessage = memo(function MarkdownMessage({
  text,
  className,
}: MarkdownMessageProps) {
  if (!text) return null;
  return (
    <MessageResponse
      className={className}
      components={MARKDOWN_COMPONENTS}
    >
      {text}
    </MessageResponse>
  );
});

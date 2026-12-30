import { MessageResponse } from "@/components/ai-elements/message";
import { CheckIcon, CopyIcon } from "lucide-react";
import {
  type AnchorHTMLAttributes,
  type HTMLAttributes,
  memo,
  useState,
} from "react";
import { extractCodeBlockProps, MarkdownCodeBlock } from "./MarkdownCodeBlock";

const InertUriLink = memo(function InertUriLink({
  href,
  children,
}: AnchorHTMLAttributes<HTMLAnchorElement>) {
  const [copied, setCopied] = useState(false);
  const uri = href ?? "";

  const handleCopy = () => {
    if (!uri || typeof navigator === "undefined" || !navigator.clipboard) return;
    void navigator.clipboard.writeText(uri).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <button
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
        <CheckIcon className="size-3 text-emerald-500 shrink-0" />
      ) : (
        <CopyIcon className="size-3 text-muted-foreground shrink-0" />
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

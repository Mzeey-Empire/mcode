import { memo, useMemo } from "react";
import { cn } from "@/lib/utils";
import { isEmptyCommentHtml, sanitizeCommentHtml } from "../lib/sanitize-comment-html";
import { CommentHtml } from "./CommentHtml";
import { RemoteMarkdown } from "./RemoteMarkdown";
import { REMOTE_PROSE_CLASS } from "./remote-prose-class";

const HTML_BLOCK_CLASS = [
  "[&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-hover/30 [&_pre]:p-3 [&_pre]:font-mono [&_pre]:text-xs",
  "[&_pre_code]:bg-transparent [&_pre_code]:p-0",
  "[&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 [&_blockquote]:text-muted",
  "[&_details]:rounded-md [&_details]:border [&_details]:border-border/45 [&_details]:px-3 [&_details]:py-2",
  "[&_summary]:cursor-pointer [&_summary]:text-xs [&_summary]:font-medium",
].join(" ");

/** Props for one comment's body. */
export interface PullRequestCommentBodyProps {
  /** Markdown source, shown when GitHub's rendered HTML is missing or shows nothing. */
  body: string;
  /** GitHub's rendered HTML for `body`. Untrusted; sanitised here before it is shown. */
  bodyHtml?: string | null;
  className?: string;
  /** Typography for the rendered HTML, in place of the comment prose the thread bodies share. */
  proseClassName?: string;
}

/**
 * One comment's text. GitHub's rendered HTML is preferred because it carries pictures, video, and audio the
 * Markdown source cannot show; the Markdown renderer is the fallback and never fetches a sender's image.
 */
export const PullRequestCommentBody = memo(function PullRequestCommentBody({
  body,
  bodyHtml,
  className,
  proseClassName = REMOTE_PROSE_CLASS,
}: PullRequestCommentBodyProps) {
  const nodes = useMemo(() => (bodyHtml ? sanitizeCommentHtml(bodyHtml) : null), [bodyHtml]);
  if (!nodes || isEmptyCommentHtml(nodes)) return <RemoteMarkdown content={body} className={className} />;
  return (
    <div className={cn("min-w-0 break-words text-sm leading-relaxed text-ink/90", className)}>
      <div className={cn(proseClassName, HTML_BLOCK_CLASS)}>
        <CommentHtml nodes={nodes} />
      </div>
    </div>
  );
});

PullRequestCommentBody.displayName = "PullRequestCommentBody";

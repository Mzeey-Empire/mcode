import { lazy, Suspense, useCallback, useMemo, type MouseEvent } from "react";
import { useLinkMenu } from "@/features/links/link-context-menu";
import { isWebLink } from "@/features/links/link-destinations";
import { openLink } from "@/features/links/open-link";
import { reconstructWithChangeMap } from "@/lib/diff-preview-content";
import type { ParsedDiffLine } from "@/lib/diff-parser";

/**
 * Lazy-loaded inner renderer. Bundles `react-markdown`, `remark-gfm` and
 * our diff-markers plugin into a separate chunk so the diff preview only
 * pulls them in when the user actually clicks Preview.
 */
const PreviewMarkdown = lazy(() => import("./DiffPreviewMarkdown"));

/** Props for {@link DiffPreview}. */
interface DiffPreviewProps {
  /** Pre-parsed diff lines from the parent (avoids re-parsing the raw diff string). */
  lines: ParsedDiffLine[];
  /** Thread that owns the Review; it hosts a link that opens in the right panel or the in-app Browser. */
  threadId?: string | null;
}

/**
 * Whole-file Markdown preview with GitHub-style change highlighting.
 *
 * Reconstructs the post-change content from the parsed diff lines and
 * tags each block whose source range contains an added line so the
 * renderer can tint it sage. Removed content is omitted from the preview
 * — the raw diff view shows it.
 */
export function DiffPreview({ lines, threadId = null }: DiffPreviewProps) {
  const { content, addedLines } = useMemo(
    () => reconstructWithChangeMap(lines),
    [lines],
  );
  // Only web links follow the click rule; anything else keeps the browser's own handling.
  const onLinkClick = useCallback(
    (href: string, event: MouseEvent<HTMLAnchorElement>) => {
      if (!isWebLink(href)) return;
      event.preventDefault();
      openLink({ url: href, threadId, event });
    },
    [threadId],
  );
  const { openMenu, menu } = useLinkMenu(threadId);

  return (
    <div className="p-4 text-sm leading-relaxed text-ink/85">
      <Suspense
        fallback={
          <span className="text-muted text-sm">Loading preview…</span>
        }
      >
        <PreviewMarkdown content={content} addedLines={addedLines} onLinkClick={onLinkClick} onLinkContextMenu={openMenu} />
      </Suspense>
      {menu}
    </div>
  );
}

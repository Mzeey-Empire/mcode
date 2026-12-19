import { Suspense, useMemo, useState } from "react";
import { assemblingParts, committedStreamingText, type AssemblingPart } from "./streaming-blocks";
import { TURN_PROSE_CLASS } from "./narrative-layout";
import { useSubagentThreadId } from "./subagent-provider";
import { useThreadRecord } from "@/stores/thread-selectors";
import { useBlockReveal } from "./useBlockReveal";
import { stripPlanFences } from "@/lib/plan-fences";

import { LazyMarkdownContent } from "@/components/chat/LazyMarkdownContent";
import type { Components } from "react-markdown";

interface DeltaBlockProps {
  /** The streamed response text to display. */
  text: string;
  /**
   * When true, an unfinished block stays hidden until its blank line, the start of
   * the next block (a list item, heading, fence, table), or its closing fence commits it; open fences and tables show a
   * skeleton instead. Each committed block then enters whole, one at a time.
   * When false, the full text renders. Defaults to true.
   */
  isStreaming?: boolean;
  /**
   * When true, an unclosed plan fence stays hidden because more text may still close it.
   * Defaults to `isStreaming`; the turn can still be running after the text's own stream ended.
   */
  textMayContinue?: boolean;
  /** Thread that owns the text, so a reveal in progress carries over when this block is replaced. Defaults to the enclosing thread. */
  revealThreadId?: string;
  /** The answer the text belongs to. Defaults to the thread's live answer, which the persisted answer takes over. */
  revealKey?: string;
  /**
   * Whether text this block mounts with arrived live in a watched thread. Defaults to true. A block that kept
   * streaming's element after the text settled passes false, so settled text never counts as a new arrival.
   */
  watchedArrival?: boolean;
  /** Keeps selected-text highlights on the rendered markdown, as the settled response does. Defaults to false. */
  chatHighlighting?: boolean;
}

/** Skeleton for a construct whose closing marker has not streamed in yet. */
function StreamingSkeleton({ label, rows, columns }: { label: string; rows: number; columns?: number }) {
  return (
    <div className="my-2" data-testid="streaming-skeleton" aria-label={label}>
      <div className="mb-1.5 flex items-center gap-1.5 text-xs text-muted">
        <span className="size-1.5 rounded-full bg-primary animate-pulse" />
        {label}
      </div>
      {columns === undefined ? (
        <div className="rounded-lg border border-border/60 bg-hover/30 p-4 space-y-2">
          {Array.from({ length: Math.min(Math.max(1, rows), 8) }, (_, i) => (
            <div
              key={i}
              className="h-3 rounded bg-muted/15 animate-pulse"
              style={{ width: `${55 + ((i * 37) % 40)}%`, animationDelay: `${i * 60}ms` }}
            />
          ))}
        </div>
      ) : (
        <div className="rounded-lg border border-border/60 overflow-hidden">
          <div className="h-8 bg-hover/50 border-b border-border/60 animate-pulse" />
          {Array.from({ length: Math.min(rows, 8) }, (_, r) => (
            <div key={r} className="flex border-b border-border/40 last:border-0">
              {Array.from({ length: Math.min(Math.max(1, columns), 8) }, (_, c) => (
                <div key={c} className="flex-1 px-3 py-2 border-r border-border/40 last:border-0">
                  <div
                    className="h-3 rounded bg-muted/15 animate-pulse"
                    style={{ animationDelay: `${(r * columns + c) * 70}ms` }}
                  />
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

interface PendingSkeleton {
  label: string;
  rows: number;
  columns?: number;
}

function pendingSkeletons(parts: readonly AssemblingPart[]): PendingSkeleton[] {
  return parts.map((part) => {
    if (part.kind === "table") return { label: "table assembling", rows: part.rows.length, columns: part.header.length };
    const label = part.lang === "mermaid" ? "diagram" : part.lang || "code";
    return { label: `${label} assembling`, rows: part.code.split("\n").length };
  });
}

function useRevealedBlocks(text: string, isStreaming: boolean, textMayContinue: boolean) {
  const visibleText = useMemo(() => stripPlanFences(text, textMayContinue), [text, textMayContinue]);
  const { committed } = useMemo(() => committedStreamingText(visibleText), [visibleText]);
  const skeletons = useMemo(() => (isStreaming ? pendingSkeletons(assemblingParts(visibleText)) : []), [isStreaming, visibleText]);
  return { content: isStreaming ? committed : visibleText, skeletons };
}

/**
 * Until a block commits there is nothing to show. The marker lets the row around it give up its space,
 * so "Answering" sits where "Thinking" sat and moves only when words arrive.
 */
function revealIsEmpty(shown: string, skeletons: readonly PendingSkeleton[]): boolean {
  return shown.trim() === "" && skeletons.length === 0;
}

/**
 * The skeletons to show. One stands for the last block, so it waits until the blocks before it are shown. When its
 * block completes, the text no longer has an open fence or table to describe, yet the skeleton stands until the
 * block is due and then gives way to it in the same render.
 */
function usePendingSkeletons(skeletons: PendingSkeleton[], waiting: boolean, holding: boolean): PendingSkeleton[] {
  const [standing, setStanding] = useState<PendingSkeleton[]>([]);
  // Only a skeleton is remembered, never its absence: `waiting` is a render behind when the block it stood for arrives.
  if (!waiting && skeletons.length > 0 && skeletons !== standing) setStanding(skeletons);
  if (!waiting) return skeletons;
  return holding ? standing : [];
}

/**
 * A fenced block is not an element of its own (the code override renders it), so its entrance needs one to sit on.
 * It wraps every fence, entering or not, so the block is never rebuilt when its entrance ends.
 */
const REVEALED_BLOCKS: Partial<Components> = {
  pre: ({ children, className, style }) => (
    <div className={`[&:last-child>*]:mb-0${className ? ` ${className}` : ""}`} style={style}>{children}</div>
  ),
};

/**
 * Agent response text that reveals finished blocks one at a time while `isStreaming`,
 * and the full text once it settles.
 *
 * Streaming and settled text share one `MarkdownContent` element, so settling
 * reconciles the blocks already shown instead of remounting them, and
 * markdown re-parses at safe boundaries rather than per delta.
 */
export function DeltaBlock({ text, isStreaming = true, textMayContinue = isStreaming, revealThreadId, revealKey, watchedArrival = true, chatHighlighting }: DeltaBlockProps) {
  const { content, skeletons } = useRevealedBlocks(text, isStreaming, textMayContinue);
  const scopeThreadId = useSubagentThreadId();
  const threadId = revealThreadId ?? scopeThreadId;
  const liveAnswerKey = useThreadRecord(threadId, (record) => record.currentTurnResponseKey);
  const { text: shown, entering, finish, waiting, holding } = useBlockReveal(content, isStreaming, { threadId, revealKey: revealKey ?? liveAnswerKey, watchedArrival, assembling: skeletons.length > 0 });
  const pending = usePendingSkeletons(skeletons, waiting, holding);
  return (
    <div className={TURN_PROSE_CLASS} onClick={finish} data-reveal-empty={revealIsEmpty(shown, pending) ? "" : undefined}>
      {shown !== "" && (
        <Suspense fallback={<p className="whitespace-pre-wrap">{shown}</p>}>
          <LazyMarkdownContent content={shown} isStreaming={false} blockEntrances={entering} componentOverrides={REVEALED_BLOCKS} threadId={chatHighlighting ? threadId : undefined} chatHighlighting={chatHighlighting} />
        </Suspense>
      )}
      {pending.map((skeleton, index) => <StreamingSkeleton key={index} {...skeleton} />)}
    </div>
  );
}

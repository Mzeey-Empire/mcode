import { Spinner } from "@/components/ui/spinner";
import { StickyUserMessage } from "@/components/chat/StickyUserMessage";
import type { UserMessagePreview } from "@/components/chat/user-message-preview";
import type { SelectedTextComment } from "@mcode/contracts/models/selected-text-comment";
import { useEffect, useMemo, useState, type RefObject } from "react";
import type { SelectedTextCommentEditorDraft } from "@/stores/composerDraftStore";
import type { Message } from "@/transport/types";
import type { ViewportInsets } from "@/components/ui/virtual-viewport";
import { JumpToLatestPill } from "./JumpToLatestPill";
import { RunningWorkMarkerButton } from "./RunningWorkMarker";
import type { RunningWorkMarker } from "./running-work-marker";
import { SelectedTextCommentControls } from "./selection/SelectedTextCommentControls";
import type { SelectedTextCommentEditorScope } from "./selection/SelectedTextCommentControls";
import { SelectedTextCommentMarkers } from "./selection/SelectedTextCommentMarkers";

/** Gap between the top of the composer chrome and the composer card. */
export const COMPOSER_CARD_OFFSET = 16;

/**
 * Blank space the transcript keeps above the composer chrome so its last line can scroll clear of
 * the jump pill, whose top edge sits 50px above that chrome. Set it from the pill's geometry below.
 */
export const JUMP_TO_LATEST_CLEARANCE = 56;

/**
 * Height of the opaque strip that keeps transcript text out from under the pill while it shows. The pill's top
 * edge sits 66px above the composer card, so the strip is opaque past it, with a soft edge above.
 */
const JUMP_TO_LATEST_BAND_HEIGHT = 96;

/** Props for transcript controls that float above the virtual rows. */
interface MessageListOverlaysProps {
  readonly messages: Message[];
  readonly isLoadingMore: boolean;
  readonly isLoadingNewer: boolean;
  readonly onSelectedTextComment: ((comment: SelectedTextComment) => void) | undefined;
  readonly onDeleteSelectedTextComment: ((comment: SelectedTextComment) => void) | undefined;
  readonly onSelectedTextCommentEditorChange:
    | ((editor: SelectedTextCommentEditorDraft | undefined) => void)
    | undefined;
  readonly selectedTextCommentEditor: SelectedTextCommentEditorDraft | undefined;
  readonly selectedTextCommentEditorScope: SelectedTextCommentEditorScope | undefined;
  readonly onOpenSelectedTextCommentEditor: ((comment: SelectedTextComment) => void) | undefined;
  /** Scroll viewport that bounds selected-text controls. */
  readonly viewportRef: RefObject<HTMLElement | null>;
  /** Thread whose transcript is currently rendered in the viewport. */
  readonly renderedThreadId: string | null | undefined;
  readonly stickyPreview: UserMessagePreview | null;
  readonly contentPaddingRight?: string;
  readonly isStickyVisible: boolean;
  /** The pinned prompt takes one line because the visible transcript is short. */
  readonly compactSticky?: boolean;
  readonly onJumpToUserMessage: () => void;
  /** Header and composer chrome the overlays sit inside of. */
  readonly chromeInsets: ViewportInsets;
  readonly showJumpToLatest: boolean;
  /** An answer landed below the reader, so the pill says so. */
  readonly newReplyBelow?: boolean;
  readonly onJumpToLatest: () => void;
  /** Background work still runs and its Still running block is out of view. */
  readonly runningWork?: RunningWorkMarker | null;
  readonly onShowRunningWork?: () => void;
}

/** Renders transcript affordances that are independent of virtual row layout. */
export function MessageListOverlays({
  messages,
  isLoadingMore,
  isLoadingNewer,
  onSelectedTextComment,
  onDeleteSelectedTextComment,
  onSelectedTextCommentEditorChange,
  selectedTextCommentEditor,
  selectedTextCommentEditorScope,
  onOpenSelectedTextCommentEditor,
  viewportRef,
  renderedThreadId,
  stickyPreview,
  contentPaddingRight,
  isStickyVisible,
  compactSticky = false,
  onJumpToUserMessage,
  chromeInsets,
  showJumpToLatest,
  newReplyBelow,
  onJumpToLatest,
  runningWork,
  onShowRunningWork,
}: MessageListOverlaysProps) {
  const messageIds = useMemo(() => messages.map((message) => message.id), [messages]);

  return (
    <>
      {onSelectedTextComment && (
        <SelectedTextCommentControls
          key={renderedThreadId ?? "no-rendered-thread"}
          onSelectedTextComment={onSelectedTextComment}
          onDeleteSelectedTextComment={onDeleteSelectedTextComment}
          editor={selectedTextCommentEditor}
          onSelectedTextCommentEditorChange={onSelectedTextCommentEditorChange}
          selectedTextCommentEditorScope={selectedTextCommentEditorScope}
          viewportRef={viewportRef}
          renderedThreadId={renderedThreadId}
          messageIds={messageIds}
        />
      )}
      {onOpenSelectedTextCommentEditor && (
        <SelectedTextCommentMarkers
          viewportRef={viewportRef}
          renderedThreadId={renderedThreadId}
          editor={selectedTextCommentEditor}
          onOpenComment={onOpenSelectedTextCommentEditor}
        />
      )}
      {/* Equal-layer indicators follow the markers so loading and sticky content stay above them.
          The anchors hang them from the chrome edges instead of the transcript's. */}
      <div className="absolute inset-x-0" style={{ top: chromeInsets.top }}>
        {isLoadingMore && <PaginationIndicator placement="top" delayMs={300} />}
        {stickyPreview && (
          <StickyUserMessage
            key={stickyPreview.text}
            preview={stickyPreview}
            contentPaddingRight={contentPaddingRight}
            visible={isStickyVisible}
            compact={compactSticky}
            onJumpToMessage={onJumpToUserMessage}
          />
        )}
      </div>
      <div className="absolute inset-x-0" style={{ bottom: chromeInsets.bottom }}>
        {isLoadingNewer && <PaginationIndicator placement="bottom" delayMs={300} />}
      </div>
      <TailControls
        chromeInsets={chromeInsets}
        contentPaddingRight={contentPaddingRight}
        showJumpToLatest={showJumpToLatest}
        newReplyBelow={newReplyBelow}
        onJumpToLatest={onJumpToLatest}
        runningWork={runningWork}
        onShowRunningWork={onShowRunningWork}
      />
    </>
  );
}

/** The pills that float above the composer: the way back to the tail and the way to running background work. */
function TailControls({ chromeInsets, contentPaddingRight, showJumpToLatest, newReplyBelow, onJumpToLatest, runningWork, onShowRunningWork }: Pick<
  MessageListOverlaysProps,
  "chromeInsets" | "contentPaddingRight" | "showJumpToLatest" | "newReplyBelow" | "onJumpToLatest" | "runningWork" | "onShowRunningWork"
>) {
  if (!showJumpToLatest && !runningWork) return null;
  return (
    <>
      {/* A reader scrolled up has text passing the pills' place, so the strip behind them stays clear while one shows.
          The right inset is the transcript scrollbar's track, so the strip never paints over its thumb. */}
      <div
        aria-hidden
        data-testid="jump-to-latest-band"
        className="pointer-events-none absolute left-0 right-[var(--scrollbar-size)] z-(--layer-sticky) bg-gradient-to-t from-background from-75% to-transparent"
        style={{ bottom: chromeInsets.bottom - COMPOSER_CARD_OFFSET, height: JUMP_TO_LATEST_BAND_HEIGHT }}
      />
      {/* The right inset keeps the pills off the docked overview's reserve so they centre on the
      conversation column. */}
      <div
        className="pointer-events-none absolute left-0 z-(--layer-sticky) h-14"
        style={{ right: contentPaddingRight ?? 0, bottom: chromeInsets.bottom - COMPOSER_CARD_OFFSET }}
      >
        {/* A hidden-overflow box with a stable gutter reserves the transcript scrollbar's width, and
            its vertical padding leaves room for the pill's shadow. */}
        <div className="absolute inset-x-0 bottom-2.5 flex justify-center gap-2 overflow-y-hidden py-6 [scrollbar-gutter:stable]">
          {runningWork && onShowRunningWork && <RunningWorkMarkerButton marker={runningWork} onShow={onShowRunningWork} />}
          {showJumpToLatest && <JumpToLatestPill onJumpToLatest={onJumpToLatest} newReply={newReplyBelow} />}
        </div>
      </div>
    </>
  );
}

/** Displays progress while directional message history is loading. */
function PaginationIndicator({ placement, delayMs = 0 }: { readonly placement: "top" | "bottom"; readonly delayMs?: number }) {
  // Local history fetches usually resolve fast enough that showing the spinner
  // every time would flash; it only earns visibility on slow loads.
  const [visible, setVisible] = useState(delayMs === 0);
  useEffect(() => {
    if (delayMs === 0) return;
    const timer = setTimeout(() => setVisible(true), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs]);
  const positionClass = placement === "top" ? "top-2" : "bottom-2";
  if (!visible) return null;
  return (
    <div className={`absolute ${positionClass} left-1/2 z-(--layer-sticky) -translate-x-1/2`}>
      <div className="rounded-md border border-border/40 bg-background/80 px-2 py-1 backdrop-blur-sm">
        <Spinner size={16} className="text-muted/70" />
      </div>
    </div>
  );
}

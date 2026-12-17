import { memo, useMemo, useState, useCallback, useRef, useEffect, useSyncExternalStore, Suspense, type ReactNode, type RefObject } from "react";
import type { Message } from "@/transport";
import { ImageIcon, Copy, Check, Target, CornerDownRight } from "lucide-react";
import { ForkIcon, WarningIcon } from "@/components/ui/icon-map";
import { cn } from "@/lib/utils";
import { useToastStore } from "@/stores/toastStore";
import { LazyMarkdownContent } from "@/components/chat/LazyMarkdownContent";
import { isHiddenPlanAnswer, stripPlanFences } from "@/lib/plan-fences";
import { stripInjectedFiles } from "@/lib/file-tags";
import {
  buildStoredAttachmentImageSrc,
  getAttachmentTransportUrlSnapshot,
  subscribeToAttachmentTransportUrl,
} from "@/lib/attachment-url";
import { FileAttachmentTile } from "@/components/chat/FileAttachmentTile";
import { ImageAttachmentLightbox, type ImageLightboxSlide } from "@/components/chat/ImageAttachmentLightbox";
import { SentBrowserNotesTile } from "@/features/preview/notes/SentBrowserNotesTile";
import { readSentNotes } from "@/features/preview/notes/sentBrowserNotes";
import { useThreadRecord } from "../state";
import { StartupFixParentLink } from "@/features/thread-startup/StartupFixLinks";
import { AnsweredSummary } from "@/components/chat/plan-questions/AnsweredSummary";
import { usePlanStore } from "@/stores/planStore";
import { useThreadStore } from "@/stores/threadStore";
import { Button } from "@/components/ui/button";
import { DeltaBlock } from "../narrative/DeltaBlock";
import { finishParagraphReveals, observeParagraphThread, startsParagraphReveal, useParagraphArrival, useParagraphRevealing } from "../narrative/paragraph-reveal";
import { TURN_PROSE_CLASS } from "../narrative/narrative-layout";
import { ClampedUserText } from "./ClampedUserText";
import { PersistedTurnHooks } from "../narrative/PersistedTurnHooks";
import { TimelineNote } from "../narrative/TimelineNote";
import { NarrativeToolRow } from "../narrative/NarrativeToolRow";
import { PlannedRestartNotice } from "../narrative/PlannedRestartNotice";
import { ActionStopNote } from "@/features/thread-startup";
import { isPlannedRestartNotice } from "@mcode/shared/planned-restart";
import { parseGoalStatusNotice } from "@/lib/goal-message";
import { useRetriableAttachmentImage } from "@/components/chat/useRetriableAttachmentImage";
import { MentionedText } from "@/components/chat/MentionedText";
import { SelectedTextCommentsComposerAttachment } from "../composer/SelectedTextCommentsComposerAttachment";
import { isCurrentComposerProviderNotice } from "../notices/provider-notices";
import { TURN_REVERT_NOTICE_KINDS, TurnRevertReceipt } from "../turn-revert/TurnRevertReceipt";
import { HtmlVisualFrame } from "../html-visual/HtmlVisualFrame";
import { ProviderSwitchMarker } from "../provider-switch/ProviderSwitchMarker";
import { ThreadMoveMarker } from "../thread-move/ThreadMoveMarker";
import { PullRequestWakeNotes } from "./PullRequestWakeNotes";
import { providerLabel } from "@/components/ui/provider-icon";

/** Text may still arrive while the turn runs, even after its own text stream ended at a boundary. */
function isTextStillArriving(textIsStreaming: boolean | undefined, agentDisplayState: AgentDisplayState | undefined): boolean {
  return Boolean(textIsStreaming) || agentDisplayState?.phase === "streaming" || agentDisplayState?.phase === "finalizing";
}

/**
 * Returns true when the assistant message body collapses to nothing visible
 * after stripping content that other components render (the plan-questions
 * fenced block is consumed by the wizard, so it must not also leave behind
 * an empty assistant bubble — which is what cursor-agent's strict "Output
 * ONLY the plan-questions block" obedience produces).
 */
function isAssistantContentEmpty(content: string, isStreaming: boolean): boolean {
  const stripped = stripPlanFences(content, isStreaming);
  return stripped.trim().length === 0;
}

/** Parses the message content of a synthetic agent-error system message. Returns the error text, or null if not an agent error. */
/**
 * Detect a user-typed /goal SET form (`/goal <condition>` with non-empty,
 * non-control argument). The server rewrites the wire payload into a
 * directive and dispatches it to the agent without emitting a separate
 * assistant "Goal set: ..." status message, so the user's bubble shows the
 * stripped objective with a quiet "Sent as goal" footer. Returns null for
 * control forms (clear, reset, show, empty) because those get an assistant
 * receipt from the server.
 */
function parseUserGoalCommand(content: string): { condition: string } | null {
  const m = /^\s*\/goal\b\s*([\s\S]*)$/.exec(content);
  if (!m) return null;
  const arg = m[1].trim();
  if (arg === "") return null;
  const lower = arg.toLowerCase();
  if (lower === "clear" || lower === "reset" || lower === "show") return null;
  return { condition: arg };
}

/**
 * Compact goal lifecycle receipt: an amber target glyph beside a mono
 * small-caps label, with an optional muted suffix (e.g. a duration). It marks
 * the two bookends of a goal's life in one consistent, legible vocabulary —
 * "Sent as goal" under the user's setting message and "Goal achieved" on the
 * agent side — so neither reads as a throwaway footnote or a faint hairline.
 * Amber is the app's single accent and is sanctioned for state indicators, so
 * the marker catches the glance while staying quiet (no chip, no fill).
 */
function GoalReceipt({
  label,
  suffix,
  tone = "accent",
  className,
}: {
  label: string;
  suffix?: string;
  /**
   * `accent` spends the amber lamp on a noteworthy state (goal achieved);
   * `muted` keeps a routine confirmation (sent as goal) quiet and neutral so
   * the accent stays rationed per the One-Lamp rule.
   */
  tone?: "accent" | "muted";
  className?: string;
}) {
  return (
    <span
      data-testid="goal-receipt"
      className={cn(
        "inline-flex items-center gap-1.5 font-mono text-xs font-medium uppercase tracking-[0.18em]",
        tone === "muted" ? "text-muted" : "text-primary",
        className,
      )}
    >
      <Target size={13} className="shrink-0" aria-hidden="true" />
      <span>{label}</span>
      {suffix && (
        <span className="font-normal normal-case tracking-normal tabular-nums text-muted/75">
          {suffix}
        </span>
      )}
    </span>
  );
}

/**
 * Hairline chapter-break rendering for /goal command notices. Used by both
 * the user-typed SET form and assistant-emitted SHOW/CLEAR confirmations.
 * Mirrors the existing system-message divider pattern (hairline + glyph +
 * caption) but tinted with the amber `primary` accent so /goal events read
 * as structural marks rather than card chips in the transcript.
 *
 * Layout (collapsed): ─── ◎ GOAL SET "<condition>" /GOAL CLEAR ─── (truncated)
 * Layout (expanded):  ─── ◎ GOAL SET /GOAL CLEAR ───
 *                          "<condition wrapping across multiple lines>"
 *
 * The condition is a button that toggles expansion so long directives stay
 * readable. `dir="auto"` lets the browser pick reading order from the
 * content itself so RTL or mixed-script conditions render naturally.
 * `[overflow-wrap:anywhere]` allows breaking inside long unbroken tokens
 * (URLs, hashes) that ordinary `break-words` would leave to overflow.
 */
function GoalPill({ label, condition, hint }: { label: string; condition?: string; hint?: string }) {
  const [expanded, setExpanded] = useState(false);

  const labelEl = (
    <span className="font-mono text-xs uppercase tracking-[0.2em] text-primary">
      {label}
    </span>
  );
  const hintEl = hint ? (
    <span className="shrink-0 font-mono text-xs uppercase tracking-[0.18em] text-muted/70">
      {hint}
    </span>
  ) : null;
  const iconEl = (
    <Target
      data-testid="target-icon"
      size={12}
      className="shrink-0 self-center text-primary"
      aria-hidden="true"
    />
  );

  if (expanded && condition) {
    return (
      <div
        className="flex items-start gap-3 py-2"
        data-testid="goal-pill"
        data-expanded="true"
        role="note"
        aria-label={`${label}: ${condition}`}
      >
        <div className="mt-2 h-px flex-1 bg-primary/40" />
        <div className="flex min-w-0 flex-col items-start gap-1.5">
          <div className="flex items-baseline gap-2.5">
            {iconEl}
            {labelEl}
            {hintEl}
          </div>
          <button
            type="button"
            onClick={() => setExpanded(false)}
            aria-expanded="true"
            aria-label="Collapse goal condition"
            dir="auto"
            className="cursor-pointer text-left font-serif text-sm italic leading-snug text-ink [overflow-wrap:anywhere] hover:text-ink/80"
          >
            &ldquo;{condition}&rdquo;
          </button>
        </div>
        <div className="mt-2 h-px flex-1 bg-primary/40" />
      </div>
    );
  }

  return (
    <div
      className="flex items-center gap-3 py-2"
      data-testid="goal-pill"
      data-expanded="false"
      role="note"
      aria-label={condition ? `${label}: ${condition}` : label}
    >
      <div className="h-px flex-1 bg-primary/40" />
      <div className="flex min-w-0 items-baseline gap-2.5">
        {iconEl}
        {labelEl}
        {condition && (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  onClick={() => setExpanded(true)}
                  aria-expanded="false"
                  aria-label="Expand full goal condition"
                  dir="auto"
                  className="min-w-0 cursor-pointer text-fade text-left font-serif text-sm italic leading-snug text-ink hover:text-ink/80"
                >
                  &ldquo;{condition}&rdquo;
                </button>
              }
            />
            <TooltipContent>{condition}</TooltipContent>
          </Tooltip>
        )}
        {hintEl}
      </div>
      <div className="h-px flex-1 bg-primary/40" />
    </div>
  );
}

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { AgentDisplayState } from "./virtual-items";
import { turnCountsLabel, type TurnCounts } from "../turn/TurnMetaLine";

const COMPLETED_AGENT_DISPLAY_STATE: AgentDisplayState = { phase: "completed" };

/** Props for {@link MessageBubble}. */
interface MessageBubbleProps {
  /** The message object to render. */
  message: Message;
  /** Controls whether message actions such as copy or fork are available. */
  interactive?: boolean;
  /** Called when the user forks from this message. Only agent messages offer Fork. */
  onBranch?: (message: Message) => void;
  /** Called when the user clicks a quote block to scroll to the original message. */
  onScrollToMessage?: (messageId: string) => void;
  /** Lifecycle state that controls the visible treatment of this agent response. */
  agentDisplayState?: AgentDisplayState;
  /** Whether the response text remains open independently of turn activity. */
  textIsStreaming?: boolean;
  /** Whether a child prompt displays its parent-agent provenance label. */
  showParentAgentProvenance?: boolean;
  /** Step and sub-agent counts of this settled turn, shown after the answer's actions. */
  turnCounts?: TurnCounts;
}

/** Single image thumbnail with error fallback and optional full-size preview. */
function ImageThumbnail({
  src,
  name,
  single,
  onOpenPreview,
}: {
  src: string;
  name: string;
  single: boolean;
  onOpenPreview?: () => void;
}) {
  const image = useRetriableAttachmentImage(src);

  const frame = cn(
    "relative overflow-hidden rounded-xl bg-hover/40 ring-1 ring-border/40",
    single ? "max-w-[240px]" : "max-w-[140px]",
  );

  if (image.failed) {
    return (
      <div className={frame}>
        <div className="flex items-center gap-2 rounded-xl bg-hover/50 px-3 py-2.5">
          <ImageIcon size={14} className="shrink-0 text-muted" />
          <span className="text-fade text-xs text-muted">{name}</span>
        </div>
      </div>
    );
  }

  const imgEl = (
    <>
      <img
        src={image.src}
        alt={name}
        className={cn(
          "block h-auto max-h-[160px] w-full object-contain transition-opacity",
          image.retrying ? "min-h-16 min-w-24 opacity-0" : "opacity-100",
        )}
        loading="lazy"
        onError={image.onError}
        onLoad={image.onLoad}
        style={{ imageOrientation: "from-image" }}
      />
      {image.retrying ? (
        <span className="absolute inset-0 flex items-center justify-center text-muted/70">
          <ImageIcon size={14} className="animate-pulse" aria-hidden />
        </span>
      ) : null}
    </>
  );

  if (onOpenPreview) {
    return (
      <button
        type="button"
        className={cn(
          frame,
          "block w-full cursor-pointer bg-transparent p-0 text-left outline-none",
          "transition-[box-shadow,filter] hover:brightness-[1.03] hover:ring-border/65",
          "focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        )}
        aria-label={`Preview image ${name}`}
        onClick={onOpenPreview}
      >
        {imgEl}
      </button>
    );
  }

  return <div className={frame}>{imgEl}</div>;
}

/** The ring every message action draws on keyboard focus, so the prompt's Copy and the answer's Fork and Copy match. */
const ACTION_FOCUS_RING_CLASS = "outline-none focus-visible:ring-2 focus-visible:ring-focus";
// A hover-revealed control must also show while it holds focus, or its ring would draw around nothing.
const HOVER_COPY_CLASS = `flex h-7 w-7 items-center justify-center rounded-md bg-hover/60 text-muted opacity-0 transition-all hover:bg-hover hover:text-ink group-hover/msg:opacity-100 focus-visible:opacity-100 ${ACTION_FOCUS_RING_CLASS}`;
const RESTING_ACTION_CLASS = `flex size-6 items-center justify-center rounded-sm text-muted transition-colors hover:bg-hover hover:text-ink ${ACTION_FOCUS_RING_CLASS}`;

/** Copy button with check feedback. User messages reveal it on hover. */
function CopyButton({ content, className = HOVER_COPY_CLASS }: { content: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => () => clearTimeout(timerRef.current), []);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch (error: unknown) {
      useToastStore.getState().show({ kind: "failed", title: "Couldn't copy message", meta: String(error) });
    }
  }, [content]);

  return (
    <button
      type="button"
      onClick={handleCopy}
      className={className}
      aria-label="Copy message"
    >
      {copied ? <Check size={14} /> : <Copy size={14} />}
    </button>
  );
}

/**
 * A zero-width box at the right end of the footer row's last child, as tall as the row. A footer tooltip anchored
 * here, on its right side, sits past Copy and the step counts instead of over them or over the answer above.
 */
function footerRowEndAnchor(row: HTMLElement | null) {
  const last = row?.lastElementChild;
  if (!row || !last) return null;
  return {
    getBoundingClientRect: () => {
      const rowBox = row.getBoundingClientRect();
      const x = last.getBoundingClientRect().right;
      return { x, y: rowBox.y, width: 0, height: rowBox.height, top: rowBox.top, bottom: rowBox.bottom, left: x, right: x, toJSON: () => ({}) } satisfies DOMRect;
    },
  };
}

function BranchButton({ onClick, rowRef }: { onClick: () => void; rowRef: RefObject<HTMLElement | null> }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            onClick={onClick}
            className={RESTING_ACTION_CLASS}
            aria-label="Fork from this message"
          >
            <ForkIcon size={14} aria-hidden />
          </button>
        }
      />
      {/* Past the end of the row. Above it covers the start of the answer, below it covers the continuation notice, and
          beside the glyph it covers Copy and the step counts. It flips to the left only when the right edge has no room. */}
      <TooltipContent className="text-xs" side="right" anchor={() => footerRowEndAnchor(rowRef.current)}>Fork from this message</TooltipContent>
    </Tooltip>
  );
}

/**
 * Quoted message preview rendered above the bubble content when
 * `reply_to_message_id` is set on the message.
 */
function QuoteBlock({
  quotedText,
  available = true,
  onClick,
}: {
  quotedText: string;
  available?: boolean;
  onClick?: () => void;
}) {
  if (!available) {
    return (
      <div className="mb-1.5 rounded-md border-l-2 border-muted/20 bg-hover/20 px-2.5 py-1.5 select-none">
        <p className="text-xs text-muted/40 italic">Original message unavailable</p>
      </div>
    );
  }

  const label = "Reply";

  return (
    <button
      type="button"
      onClick={onClick}
      className="mb-1.5 w-full cursor-pointer rounded-md border-l-2 border-primary/40 bg-hover/30 px-2.5 py-1.5 text-left transition-colors hover:bg-hover/50 select-none"
    >
      <p className="text-xs font-semibold text-primary/60 leading-none mb-0.5">{label}</p>
      <p className="text-xs text-muted/60 text-fade italic">{quotedText}</p>
    </button>
  );
}

type Attachment = NonNullable<Message["attachments"]>[number];

const IMAGE_ATTACHMENT_ALIGNMENT_CLASS = {
  start: "flex justify-start gap-1.5",
  end: "flex justify-end gap-1.5",
} as const;

const FILE_ATTACHMENT_ALIGNMENT_CLASS = {
  start: "flex flex-wrap justify-start gap-2",
  end: "flex flex-wrap justify-end gap-2",
} as const;

/** Splits the attachments a bubble shows into images and files; sent-note snapshots render in their notes tile instead. */
function splitVisibleAttachments(attachments: Message["attachments"], previewAnnotations: Message["previewAnnotations"]) {
  const noteSnapshotIds = previewAnnotations ? readSentNotes(previewAnnotations)?.snapshotIds : undefined;
  return {
    imageAttachments: attachments?.filter((attachment) => attachment.mimeType.startsWith("image/") && !noteSnapshotIds?.has(attachment.id)) ?? [],
    fileAttachments: attachments?.filter((attachment) => !attachment.mimeType.startsWith("image/")) ?? [],
  };
}

/** Separates a message's image and file attachments and derives its preview slides. */
function useMessageAttachments(message: Message) {
  const attachmentTransportUrl = useSyncExternalStore(
    subscribeToAttachmentTransportUrl,
    getAttachmentTransportUrlSnapshot,
    getAttachmentTransportUrlSnapshot,
  );
  const { imageAttachments, fileAttachments } = useMemo(
    () => splitVisibleAttachments(message.attachments, message.previewAnnotations),
    [message.attachments, message.previewAnnotations],
  );
  const imageSlides = useMemo(
    () => {
      void attachmentTransportUrl;
      return imageAttachments.map((image) => ({
        kind: "image" as const,
        src: buildStoredAttachmentImageSrc(message.thread_id, image.id, image.mimeType),
        title: image.name,
      }));
    },
    [attachmentTransportUrl, imageAttachments, message.thread_id],
  );
  return { imageAttachments, fileAttachments, imageSlides };
}

/** Renders the image attachment strip for a transcript message. */
function MessageImageAttachments({
  message,
  images,
  align,
  testId,
  interactive = true,
  onOpenPreview,
}: {
  message: Message;
  images: Attachment[];
  align: "start" | "end";
  testId?: string;
  interactive?: boolean;
  onOpenPreview: (index: number) => void;
}) {
  if (images.length === 0) return null;
  const className = cn(
    IMAGE_ATTACHMENT_ALIGNMENT_CLASS[align],
    images.length > 2 ? "flex-wrap" : "",
  );
  return (
    <div className={className} data-testid={testId}>
      {images.map((image, index) => (
        <ImageThumbnail
          key={image.id}
          src={buildStoredAttachmentImageSrc(message.thread_id, image.id, image.mimeType)}
          name={image.name}
          single={images.length === 1}
          onOpenPreview={interactive ? () => onOpenPreview(index) : undefined}
        />
      ))}
    </div>
  );
}

/** Renders non-image attachments outside a message bubble. */
function MessageFileAttachments({ files, align }: { files: Attachment[]; align: "start" | "end" }) {
  if (files.length === 0) return null;
  return (
    <div className={FILE_ATTACHMENT_ALIGNMENT_CLASS[align]}>
      {files.map((file) => (
        <FileAttachmentTile
          key={file.id}
          variant="transcript"
          name={file.name}
          sizeBytes={file.sizeBytes}
          mimeType={file.mimeType}
        />
      ))}
    </div>
  );
}

/** Closes the message image lightbox without clearing an open preview. */
function MessageImageLightbox({
  imagePreviewIndex,
  imageSlides,
  onClose,
}: {
  imagePreviewIndex: number | null;
  imageSlides: ImageLightboxSlide[];
  onClose: () => void;
}) {
  return (
    <ImageAttachmentLightbox
      open={imagePreviewIndex !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      items={imageSlides}
      initialIndex={imagePreviewIndex ?? 0}
    />
  );
}

/** Renders actions and the timestamp for a user message. */
function UserMessageFooter({
  displayText,
  formattedTime,
  interactive,
  userGoal,
}: {
  displayText: string;
  formattedTime: string;
  interactive: boolean;
  userGoal: { condition: string } | null;
}) {
  return (
    <div className="flex items-center justify-end gap-2 pr-1">
      <UserMessageActions
        displayText={displayText}
        interactive={interactive}
      />
      <div className="flex items-center gap-2 font-mono text-xs tabular-nums text-muted">
        {userGoal && <GoalReceipt label="Sent as goal" tone="muted" />}
        <span>{formattedTime}</span>
      </div>
    </div>
  );
}

/** Renders the text content inside a user message bubble. */
function UserMessageText({ message, displayText, userGoal }: { message: Message; displayText: string; userGoal: { condition: string } | null }) {
  if (!displayText.trim()) return null;
  const hasMentions = !userGoal && Boolean(message.mentions?.length);
  return (
    <div
      className="overflow-hidden break-words rounded-xl bg-selected px-4 py-2.5 text-body text-ink [&_p]:leading-[inherit] [&_li]:leading-[inherit]"
      data-selected-text-content
      data-selected-text-eligible="true"
    >
      <ClampedUserText>
        {hasMentions ? (
          <p className="mb-2 whitespace-pre-wrap leading-relaxed"><MentionedText text={displayText} mentions={message.mentions!} pullRequestTokens /></p>
        ) : (
          <Suspense fallback={<p className="whitespace-pre-wrap leading-relaxed">{displayText}</p>}>
            <LazyMarkdownContent content={displayText} isStreaming={false} variant="user" />
          </Suspense>
        )}
      </ClampedUserText>
    </div>
  );
}

/** Renders the quoted source above a user message. */
function UserMessageQuote({
  message,
  onScrollToMessage,
}: {
  message: Message;
  onScrollToMessage?: (messageId: string) => void;
}) {
  if (!message.reply_to_message_id) return null;
  return (
    <QuoteBlock
      quotedText={message.quoted_text ?? ""}
      available={!!message.quoted_text}
      onClick={() => onScrollToMessage?.(message.reply_to_message_id!)}
    />
  );
}

/** Renders preview annotation feedback and parent-agent provenance. */
function UserMessageFeedback({
  message,
  showParentAgentProvenance,
  provenanceDetails,
}: {
  message: Message;
  showParentAgentProvenance: boolean;
  provenanceDetails: string;
}) {
  const provenance = message.parentAgentProvenance;
  return (
    <>
      {message.previewAnnotations && (
        <div className="flex justify-end">
          <SentBrowserNotesTile bundle={message.previewAnnotations} threadId={message.thread_id} />
        </div>
      )}
      {showParentAgentProvenance && provenance && (
        <div className="flex justify-end" role="note" aria-label={`Parent agent provenance: ${provenanceDetails}`} data-testid="parent-agent-provenance">
          <Tooltip>
            <TooltipTrigger
              render={<span className="font-mono text-xs text-muted/70">Parent agent</span>}
            />
            <TooltipContent>{provenanceDetails}</TooltipContent>
          </Tooltip>
        </div>
      )}
    </>
  );
}

/** Renders persisted selected-text comments above a user message. */
function UserMessageComments({ message }: { message: Message }) {
  if (!message.selectedTextComments?.length) return null;

  return (
    <SelectedTextCommentsComposerAttachment
      comments={message.selectedTextComments}
      readOnly
      onRemove={ignoreSelectedTextComment}
      onOpenSource={ignoreSelectedTextComment}
      onEdit={ignoreSelectedTextComment}
      onDelete={ignoreSelectedTextComment}
      onFocusComposer={ignoreSelectedTextComment}
      onSave={ignoreSelectedTextComment}
      onEditorChange={ignoreSelectedTextComment}
    />
  );
}

function ignoreSelectedTextComment(): void {}

/** Renders the user message action controls. */
function UserMessageActions({
  displayText,
  interactive,
}: {
  displayText: string;
  interactive: boolean;
}) {
  return (
    <div className="flex items-center gap-1.5">
      {interactive && displayText.trim() && <CopyButton content={displayText} />}
    </div>
  );
}

/** Renders a user message, including attachments and composer feedback. */
function UserMessageContent({
  message,
  interactive,
  onScrollToMessage,
  showParentAgentProvenance,
}: MessageBubbleProps & { interactive: boolean; showParentAgentProvenance: boolean }) {
  const isFirstUserMessage = useThreadRecord(message.thread_id, (record) => !record.hasMoreMessages
    && record.messages.find((item) => item.role === "user" && !item.is_internal)?.id === message.id);
  const [imagePreviewIndex, setImagePreviewIndex] = useState<number | null>(null);
  const { imageAttachments, fileAttachments, imageSlides } = useMessageAttachments(message);
  const textContent = useMemo(() => stripInjectedFiles(message.content), [message.content]);
  const userGoal = parseUserGoalCommand(textContent);
  const formattedTime = useMemo(
    () => new Date(message.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
    [message.timestamp],
  );
  if (isHiddenPlanAnswer(message)) return null;
  const displayText = userGoal ? userGoal.condition : textContent;
  const provenance = message.parentAgentProvenance;
  const provenanceDetails = provenance ? [
    `Thread ${provenance.parentThreadId}`,
    `Turn ${provenance.parentTurnId}`,
    `Item ${provenance.parentItemId}`,
    ...provenance.providerIdentities.map((identity) =>
      `${identity.providerId} ${identity.scope}: ${identity.value} (${identity.provenance})`,
    ),
  ].join(" · ") : "";
  return (
    <>
      <div className="group/msg flex flex-col items-end gap-1.5" data-message-id={message.id} data-message-role={message.role} data-thread-id={message.thread_id}>
        {isFirstUserMessage && <StartupFixParentLink threadId={message.thread_id} />}
        <div className="min-w-0 max-w-[min(82%,56rem)] space-y-1.5">
          <UserMessageQuote message={message} onScrollToMessage={onScrollToMessage} />
          <MessageImageAttachments message={message} images={imageAttachments} align="end" interactive={interactive} onOpenPreview={setImagePreviewIndex} />
          <MessageFileAttachments files={fileAttachments} align="end" />
          <UserMessageFeedback message={message} showParentAgentProvenance={showParentAgentProvenance} provenanceDetails={provenanceDetails} />
          <UserMessageComments message={message} />
          <UserMessageText message={message} displayText={displayText} userGoal={userGoal} />
          <UserMessageFooter
            displayText={displayText}
            formattedTime={formattedTime}
            interactive={interactive}
            userGoal={userGoal}
          />
        </div>
      </div>
      <MessageImageLightbox imagePreviewIndex={imagePreviewIndex} imageSlides={imageSlides} onClose={() => setImagePreviewIndex(null)} />
    </>
  );
}

/**
 * Forks created before #499 stored their ladder handoff document as a visible
 * system message. The card that rendered it is gone with the ladder, so hide
 * those rows instead of dumping the raw document into a timeline note.
 */
const LEGACY_HANDOFF_ANCHOR_MARKER = "<!-- mcode-handoff";

/** Renders a system message, including security notices and HTML visuals. */
function SystemMessageContent({ message }: Pick<MessageBubbleProps, "message">) {
  if (message.providerSwitch) return <ProviderSwitchMarker providerSwitch={message.providerSwitch} />;
  if (message.threadMove) return <ThreadMoveMarker threadMove={message.threadMove} />;
  if (message.visual) return <HtmlVisualFrame visual={message.visual} />;
  if (message.actionStop) return <ActionStopNote message={message} />;
  return <SystemNoticeContent message={message} />;
}

/** Renders a system notice or a plain timeline note. */
function SystemNoticeContent({ message }: Pick<MessageBubbleProps, "message">) {
  const currentSessionNotices = useThreadRecord(message.thread_id, (record) => record.sessionNotices);
  if (message.systemNotice?.scope === "session") return null;
  if (message.content.startsWith(LEGACY_HANDOFF_ANCHOR_MARKER)) return null;
  if (isCurrentComposerProviderNotice(message, currentSessionNotices)) return null;
  if (message.systemNotice && TURN_REVERT_NOTICE_KINDS.has(message.systemNotice.kind)) return <TurnRevertReceipt message={message} />;
  if (message.systemNotice?.kind === "security") {
    return (
      <div className="flex items-start gap-2.5 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-sm" role="alert">
        <WarningIcon size={14} className="mt-0.5 shrink-0 text-destructive" />
        <div><p className="font-medium">Security warning</p><p className="text-muted leading-relaxed">{message.content}</p></div>
      </div>
    );
  }
  if (isPlannedRestartNotice(message)) return <PlannedRestartNotice message={message} />;
  return <TimelineNote text={message.content} />;
}

/** Renders assistant goal control notices outside the normal assistant response. */
function AssistantGoalNotice({ goal }: { goal: NonNullable<ReturnType<typeof parseGoalStatusNotice>> }) {
  if (!goal) return null;
  if (goal.label === "Goal achieved") {
    return (
      <div className="flex py-1.5" role="note" aria-label={goal.hint ? `Goal achieved in ${goal.hint}` : "Goal achieved"}>
        <GoalReceipt label="Goal achieved" suffix={goal.hint ? `in ${goal.hint}` : undefined} />
      </div>
    );
  }
  return <GoalPill label={goal.label} condition={goal.condition} hint={goal.hint} />;
}

/** The live message's id is its response key, and the persisted message maps to the same key, so both rows share one reveal. */
function useResponseRevealKey(message: Message): string {
  return useThreadRecord(message.thread_id, (record) => record.assistantResponseKeys[message.id]) ?? message.id;
}

/** Whether the response keeps its paragraph reveal going, which Stop ends at once. */
function useRevealedResponse(message: Message, revealKey: string, agentDisplayState: AgentDisplayState | undefined): boolean {
  const { thread_id: threadId } = message;
  const content = stripPlanFences(message.content);
  // A settled answer keeps its thread on screen, so a later answer that arrives whole with no narration before it still reveals.
  useEffect(() => observeParagraphThread(threadId), [threadId]);
  const isLatest = useThreadRecord(threadId, (record) => record.messages.at(-1)?.id === message.id);
  const revealing = useParagraphRevealing(threadId, revealKey, content);
  const stopped = agentDisplayState?.phase === "interrupted" || agentDisplayState?.phase === "cancelled" || agentDisplayState?.phase === "errored";
  useEffect(() => {
    if (stopped) finishParagraphReveals(threadId);
  }, [stopped, threadId]);
  const [arrivedAtMount] = useState(() => isLatest && startsParagraphReveal(threadId, revealKey, content));
  const arriving = useParagraphArrival(threadId, revealKey, content);
  return (revealing || (arrivedAtMount && arriving)) && !stopped;
}

function rendersAsDelta(input: { textIsStreaming: boolean | undefined; isStreaming: boolean; phase: string | undefined; revealed: boolean }): boolean {
  return input.textIsStreaming !== undefined || input.isStreaming || input.phase === "finalizing" || input.revealed;
}

/**
 * A response that streamed in this element keeps its DeltaBlock once settled, so settling reconciles the
 * markdown instead of remounting it. Rows that mount as history never latch and keep the plain path.
 */
function useKeepsDeltaBlock(renderDelta: boolean): boolean {
  const [streamedHere, setStreamedHere] = useState(renderDelta);
  if (renderDelta && !streamedHere) setStreamedHere(true);
  return renderDelta || streamedHere;
}

/** Renders the assistant response text without metadata or action controls. */
function AssistantResponseText({
  message,
  assistantContentEmpty,
  agentDisplayState,
  textIsStreaming,
  isAgentResponseComplete,
}: {
  message: Message;
  assistantContentEmpty: boolean;
  agentDisplayState?: AgentDisplayState;
  textIsStreaming?: boolean;
  isAgentResponseComplete: boolean;
}) {
  const revealKey = useResponseRevealKey(message);
  const revealed = useRevealedResponse(message, revealKey, agentDisplayState);
  const isStreaming = textIsStreaming ?? agentDisplayState?.phase === "streaming";
  // A settled message keeps showing its paragraphs until the reveal that started on the streaming row ends.
  const renderDelta = rendersAsDelta({ textIsStreaming, isStreaming, phase: agentDisplayState?.phase, revealed });
  const keepsDelta = useKeepsDeltaBlock(renderDelta);
  if (assistantContentEmpty) return null;
  return (
    <div className={`pt-1 has-[[data-reveal-empty]]:hidden ${TURN_PROSE_CLASS}`} data-testid="assistant-response-text" data-selected-text-content data-selected-text-eligible={isAgentResponseComplete ? "true" : "false"}>
      {keepsDelta ? (
        <DeltaBlock text={message.content} isStreaming={isStreaming} revealThreadId={message.thread_id} revealKey={revealKey}
          textMayContinue={isTextStillArriving(textIsStreaming, agentDisplayState)}
          watchedArrival={renderDelta} {...(isStreaming ? {} : { chatHighlighting: true })} />
      ) : (
        <Suspense fallback={<p className="whitespace-pre-wrap">{stripPlanFences(message.content)}</p>}>
          <LazyMarkdownContent content={stripPlanFences(message.content)} isStreaming={false} threadId={message.thread_id} chatHighlighting />
        </Suspense>
      )}
    </div>
  );
}

/** Renders the settled turn's one footer row: fork and copy controls, visible at rest, then its step counts. */
function AssistantMessageActions({
  message,
  textContent,
  isAgentResponseComplete,
  onBranch,
  turnCounts,
}: {
  message: Message;
  textContent: string;
  isAgentResponseComplete: boolean;
  onBranch?: (message: Message) => void;
  turnCounts?: TurnCounts;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  if (!isAgentResponseComplete) return null;
  const summary = turnCounts ? turnCountsLabel(turnCounts) : "";
  return (
    <div ref={rowRef} className="flex h-6 items-center gap-1" data-testid="agent-message-actions">
      {onBranch && <BranchButton onClick={() => onBranch(message)} rowRef={rowRef} />}
      {textContent.trim() && <CopyButton content={textContent} className={RESTING_ACTION_CLASS} />}
      <PersistedTurnHooks threadId={message.thread_id} messageId={message.id} />
      {summary && <span className="ml-2 text-body-small text-muted" data-testid="turn-counts">{summary}</span>}
    </div>
  );
}

/** Keeps a question-free response actionable through the existing plan-answer command. */
function EmptyPlanQuestions({ message, answered }: { message: Message; answered: boolean }) {
  const [pending, setPending] = useState(false);
  const canContinue = useThreadRecord(message.thread_id, (record) => record.messages.at(-1)?.id === message.id
    && record.runtimePhase !== "running" && record.runtimePhase !== "finalizing");
  const continuePlanning = async () => {
    setPending(true);
    try {
      await useThreadStore.getState().submitPlanAnswers(message.thread_id);
    } finally {
      setPending(false);
    }
  };
  return (
    <div className={TURN_PROSE_CLASS}>
      <p>No questions to answer.</p>
      {!answered && canContinue && (
        <Button variant="link" size="compact" disabled={pending} onClick={continuePlanning}>Continue planning</Button>
      )}
    </div>
  );
}

/** Renders the receipt or recovery action that replaces a hidden question fence. */
function HiddenPlanResponse({ message, answered, textMayContinue }: { message: Message; answered: boolean; textMayContinue: boolean }) {
  if (/^\s*```plan-questions\s*\n\[\s*\]\s*\n```\s*$/.test(message.content) && !textMayContinue) {
    return <EmptyPlanQuestions message={message} answered={answered} />;
  }
  return answered ? <AnsweredSummary content={message.content} messageId={message.id} /> : null;
}

/** Render state an assistant bubble reads from outside its message. */
export interface AssistantActionRowContext {
  readonly agentDisplayState?: AgentDisplayState;
  readonly textIsStreaming?: boolean;
  readonly hasPlan: boolean;
}

/** Whether an assistant bubble renders its action row, rather than a goal notice or a hidden plan response. */
export function assistantShowsActionRow(message: Message, context: AssistantActionRowContext): boolean {
  if (parseGoalStatusNotice(stripInjectedFiles(message.content))) return false;
  if (context.hasPlan) return true;
  if (!isAssistantContentEmpty(message.content, isTextStillArriving(context.textIsStreaming, context.agentDisplayState))) return true;
  const { imageAttachments, fileAttachments } = splitVisibleAttachments(message.attachments, message.previewAnnotations);
  return imageAttachments.length > 0 || fileAttachments.length > 0;
}

/** Renders an assistant message, including its live response state. */
function AssistantMessageContent({
  message,
  onBranch,
  onScrollToMessage,
  agentDisplayState,
  textIsStreaming,
  turnCounts,
}: MessageBubbleProps) {
  const [imagePreviewIndex, setImagePreviewIndex] = useState<number | null>(null);
  const { imageAttachments, fileAttachments, imageSlides } = useMessageAttachments(message);
  const textContent = useMemo(() => stripInjectedFiles(message.content), [message.content]);
  const isAnsweredPlanMessage = useThreadRecord(message.thread_id, (record) => record.answeredPlanMessageIds.has(message.id));
  const planVersion = usePlanStore((state) => state.plansByThread[message.thread_id]
    ?.find((plan) => plan.messageId === message.id)?.version);
  const goal = parseGoalStatusNotice(textContent);
  if (goal) return <AssistantGoalNotice goal={goal} />;
  const assistantContentEmpty = isAssistantContentEmpty(message.content, isTextStillArriving(textIsStreaming, agentDisplayState));
  if (!assistantShowsActionRow(message, { agentDisplayState, textIsStreaming, hasPlan: planVersion !== undefined })) {
    return <HiddenPlanResponse message={message} answered={isAnsweredPlanMessage}
      textMayContinue={isTextStillArriving(textIsStreaming, agentDisplayState)} />;
  }
  const resolvedAgentDisplayState = agentDisplayState ?? COMPLETED_AGENT_DISPLAY_STATE;
  const isAgentResponseComplete = resolvedAgentDisplayState.phase === "completed";
  return (
    <div className="group/msg space-y-2" data-message-id={message.id} data-message-role={message.role} data-thread-id={message.thread_id}>
      {message.reply_to_message_id && (
        <QuoteBlock
          quotedText={message.quoted_text ?? ""}
          available={!!message.quoted_text}
          onClick={() => onScrollToMessage?.(message.reply_to_message_id!)}
        />
      )}
      <MessageImageAttachments message={message} images={imageAttachments} align="start" testId="assistant-image-attachments" onOpenPreview={setImagePreviewIndex} />
      <MessageFileAttachments files={fileAttachments} align="start" />
      <AssistantResponseText
        message={message}
        assistantContentEmpty={assistantContentEmpty}
        agentDisplayState={agentDisplayState}
        textIsStreaming={textIsStreaming}
        isAgentResponseComplete={isAgentResponseComplete}
      />
      {planVersion !== undefined && <p className={TURN_PROSE_CLASS}>Plan v{planVersion} is in the Plan tab.</p>}
      <AssistantMessageActions
        message={message}
        textContent={textContent}
        isAgentResponseComplete={isAgentResponseComplete}
        onBranch={onBranch}
        turnCounts={turnCounts}
      />
      <MessageImageLightbox imagePreviewIndex={imagePreviewIndex} imageSlides={imageSlides} onClose={() => setImagePreviewIndex(null)} />
    </div>
  );
}

/** The provider of the assistant message before this one, which is the coordinator that the wake-up continues. */
function coordinatorProvider(messages: readonly Message[], wakeId: string): string | undefined {
  const at = messages.findIndex((candidate) => candidate.id === wakeId);
  for (let index = (at === -1 ? messages.length : at) - 1; index >= 0; index--) {
    const candidate = messages[index];
    if (candidate?.role === "assistant" && candidate.provider) return candidate.provider;
  }
  return undefined;
}

/**
 * Opens the turn a delegated child's report woke, with the same tool-style line a background task's wake gets from
 * the provider. The report itself stays on the subagent tile, so the line names no task.
 */
function DelegatedWakeContinuation({ message }: { readonly message: Message }) {
  const provider = useThreadRecord(message.thread_id, (record) => coordinatorProvider(record.messages, message.id));
  const tasks = message.systemNotice?.delegatedTasks ?? [];
  const ended = tasks.length === 0 || tasks.some((task) => task.status !== "needs_input" && task.status !== "setup_blocked");
  const what = ended ? "finished" : "needs your answer";
  return <NarrativeToolRow icon={CornerDownRight} quiet label={`${provider ? providerLabel(provider) : "The agent"} continued after a delegated task ${what}`} />;
}

/** A user-role message Mcode sent itself, which must not read as the user's own words. */
function serverUserNotice(message: Message): ReactNode {
  if (message.role !== "user") return null;
  // A tool-style row, not a hairline note: the line opens the turn the provider started, like the first call of its work.
  if (message.systemNotice?.kind === "provider-turn") return <NarrativeToolRow icon={CornerDownRight} quiet label={message.content} />;
  if (message.systemNotice?.kind === "delegated-task") {
    // Delegated results already live on the subagent tiles; keep their wake prompt out of the user transcript.
    return <>
      {(message.systemNotice.delegatedTasks?.length ?? 0) > 0 && <DelegatedWakeContinuation message={message} />}
      {message.pullRequestWake && <PullRequestWakeNotes entries={message.pullRequestWake} />}
    </>;
  }
  return null;
}

/** Routes a message to its role-specific presentation without changing its outer memo boundary. */
function MessageRoleContent({
  message,
  interactive = true,
  onBranch,
  onScrollToMessage,
  agentDisplayState,
  textIsStreaming,
  showParentAgentProvenance = true,
  turnCounts,
}: MessageBubbleProps) {
  if (message.role === "system") return <SystemMessageContent message={message} />;
  const notice = serverUserNotice(message);
  if (notice) return notice;
  if (message.role === "user") {
    return <UserMessageContent message={message} interactive={interactive} onScrollToMessage={onScrollToMessage} agentDisplayState={agentDisplayState} showParentAgentProvenance={showParentAgentProvenance} />;
  }
  return <AssistantMessageContent textIsStreaming={textIsStreaming} turnCounts={turnCounts} message={message} interactive={interactive} onBranch={onBranch} onScrollToMessage={onScrollToMessage} agentDisplayState={agentDisplayState} showParentAgentProvenance={showParentAgentProvenance} />;
}

/** Renders a single chat message and preserves memoization across unchanged props. */
export const MessageBubble = memo(MessageRoleContent);

import { useRef, useState } from "react";
import { CircleAlert, CirclePause, FileDiff, Square, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { CopyButton } from "@/components/ui/copy-button";
import { cn } from "@/lib/utils";
import type { FilledNotice, QuietNotice, TurnEndAction, TurnEndNoticeView } from "./turn-ending-notice";
import { retriedTurnEndNotice, useRetryFocusHandoff } from "./retry-focus";

/** Handlers for the actions this build supports. A notice renders only actions with a handler. */
export type TurnEndActionHandlers = Partial<Record<TurnEndAction, () => void>>;

interface TurnEndNoticeProps {
  notice: TurnEndNoticeView;
  actions?: TurnEndActionHandlers;
  /** True while the primary action's request is in flight. */
  pending?: boolean;
  /** Why the last action failed, shown under the notice. */
  error?: string | null;
  /**
   * Answers a Retry that is restarting the recording. The notice keeps every part of its layout, so Retry
   * stays where it was, dimmed and still focusable; only the title becomes the status.
   */
  restarting?: boolean;
  /**
   * Whether the notice is a live region. A transcript that is not the open thread passes false, so a notice
   * the reader cannot see, such as the failed attempt a Retry replaced, is never announced or left in the tree.
   */
  live?: boolean;
}

// A class, not the strokeWidth prop: the base-layer `.lucide` rule outranks the SVG attribute.
const ICON_PROPS = { "aria-hidden": true, className: "size-4 shrink-0 [stroke-width:1.6]" } as const;
// An interruption is a waiting state and takes the primary lamp; only a failure takes the error color.
const FILLED_ICONS: Readonly<Record<FilledNotice["icon"], { Icon: LucideIcon; tone: string }>> = {
  failed: { Icon: CircleAlert, tone: "text-error" },
  interrupted: { Icon: CirclePause, tone: "text-primary" },
};
const TEXT_BUTTON = "h-7 px-2.5 text-body-small font-medium text-muted hover:text-ink";

/** The notice under a settled turn that did not complete. */
export function TurnEndNotice({ notice, actions = {}, pending = false, error = null, restarting = false, live = true }: TurnEndNoticeProps) {
  return (
    <div data-testid="turn-end-notice">
      {notice.style === "quiet" ? <QuietTurnEndNotice notice={notice} /> : <FilledTurnEndNotice notice={notice} actions={actions} pending={pending} restarting={restarting} live={live} />}
      {error ? <p role="alert" className="mt-1 text-body-small text-error">{error}</p> : null}
    </div>
  );
}

const RESTARTING_TITLE = "Restarting replay…";
// For a restart no click announced, which cannot happen in the app: the notice is still a Retry with a status.
const UNKNOWN_RETRIED_NOTICE: FilledNotice = { style: "filled", icon: "failed", title: RESTARTING_TITLE, primary: { action: "retry", label: "Retry" } };

/**
 * Stands in for a recording's failed-turn notice while Retry restarts it: the notice the click replaced, drawn
 * by the same component with only its status text changed. Retry stays in the same place, dimmed, and the click
 * is answered at once. Retry stays focusable: a disabled button would drop the reader's place.
 */
export function RestartingTurnEndNotice() {
  const retried = retriedTurnEndNotice();
  return <TurnEndNotice notice={retried?.style === "filled" ? retried : UNKNOWN_RETRIED_NOTICE} restarting />;
}

const QUIET_ICONS: Readonly<Record<NonNullable<QuietNotice["icon"]>, LucideIcon>> = { paused: CirclePause, files: FileDiff };

function QuietTurnEndNotice({ notice }: { notice: QuietNotice }) {
  const Icon = notice.icon ? QUIET_ICONS[notice.icon] : undefined;
  return (
    <div className="flex items-center gap-3 py-1 pr-2.5 text-muted">
      {Icon ? <Icon {...ICON_PROPS} /> : <Square {...ICON_PROPS} fill="currentColor" />}
      <div className="flex flex-col">
        <p className="text-body-small">{notice.title}</p>
        {notice.detail ? <p className="text-body-small">{notice.detail}</p> : null}
      </div>
    </div>
  );
}

interface FilledTurnEndNoticeProps {
  notice: FilledNotice;
  actions: TurnEndActionHandlers;
  pending: boolean;
  restarting: boolean;
  live: boolean;
}

function FilledTurnEndNotice({ notice, actions, pending, restarting, live }: FilledTurnEndNoticeProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { Icon, tone } = FILLED_ICONS[notice.icon];
  return (
    <div role={live ? "status" : undefined} className="flex flex-wrap items-center gap-x-3 gap-y-2.5 rounded-xl bg-panel py-2.5 pr-2.5 pl-3.5">
      {restarting ? <Spinner size={16} className="shrink-0 text-muted" /> : <Icon {...ICON_PROPS} className={cn(ICON_PROPS.className, tone)} />}
      <div className="flex min-w-0 flex-auto flex-col gap-0.5">
        <p className="text-body-small font-medium text-ink">{restarting ? RESTARTING_TITLE : notice.title}</p>
        {notice.detail ? <p className="text-body-small text-muted">{notice.detail}</p> : null}
      </div>
      {/* A notice with a detail line gives its actions a row of their own, so Retry sits in one place whatever the
          detail's length (a repeat failure's longer detail would otherwise pull Details down beside it). */}
      <div className={cn("flex items-center gap-x-3", notice.detail && "basis-full")}>
        <TurnEndPrimaryAction notice={notice} actions={actions} pending={pending} restarting={restarting} />
        {notice.details ? (
          <Button type="button" variant="ghost" className={TEXT_BUTTON} aria-expanded={detailsOpen} onClick={() => setDetailsOpen((open) => !open)}>
            {detailsOpen ? "Hide details" : "Details"}
          </Button>
        ) : null}
      </div>
      {notice.details && detailsOpen ? <TurnEndDetails text={notice.details} /> : null}
    </div>
  );
}

function TurnEndPrimaryAction({ notice, actions, pending, restarting }: { notice: FilledNotice; actions: TurnEndActionHandlers; pending: boolean; restarting: boolean }) {
  const { primary } = notice;
  const onPrimary = primary && actions[primary.action];
  const button = useRef<HTMLButtonElement>(null);
  // A Retry that restarts a recording replaces this notice's thread, so the notice that follows takes the focus.
  // A restarting notice is only a stop on the way, so the handoff outlives it.
  useRetryFocusHandoff(button, !restarting);
  // The placeholder in the replacement thread has no handler: its Retry is only there to hold the place.
  if (!primary || (!onPrimary && !restarting)) return null;
  return (
    <Button
      ref={button}
      data-turn-end-primary=""
      type="button"
      variant="subtle"
      shape="round"
      className={cn("h-7 px-3 text-body-small font-medium", restarting && "aria-disabled:pointer-events-none aria-disabled:opacity-50")}
      disabled={pending || restarting}
      focusableWhenDisabled={restarting}
      onClick={restarting ? undefined : onPrimary}
    >
      {primary.label}
    </Button>
  );
}

function TurnEndDetails({ text }: { text: string }) {
  return (
    <div className="relative min-w-0 basis-full rounded-lg bg-background py-2.5 pr-1.5 pl-3">
      <pre className="pr-7 font-mono text-caption whitespace-pre-wrap [overflow-wrap:anywhere] text-muted">{text}</pre>
      <CopyButton text={text} label="Copy details" className="absolute top-2.5 right-1.5 size-6" />
    </div>
  );
}

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, CircleAlert } from "lucide-react";
import { PaletteFooterHints, type PaletteHint } from "@/components/palette/PaletteFooterHints";
import { PaletteInput, type PaletteInputProps } from "@/components/palette/PaletteShell";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import type { FailureCopy, FailureText } from "./move-failure-copy";
import { isLocked, type MoveRun } from "./move-run";
import type { FieldText } from "./new-project-fields";

/**
 * What is being moved: `Moving`, muted, then the thread's title. Every step opens with it, so a user who comes back to
 * an open dialog reads the subject first. The title fades at the edge instead of widening the panel.
 */
function Subject({ threadTitle }: { readonly threadTitle: string }) {
  return (
    <p className="flex min-w-0 items-baseline gap-1.5 px-2.5 pt-1.5 pb-1 text-compact">
      <span className="shrink-0 text-muted">Moving</span>
      <span className="text-fade font-medium text-ink">{threadTitle}</span>
    </p>
  );
}

/** Where a step without an input sits: the step before it, which is the way back, and optionally the step's own name after it. */
export type FrameTrail =
  | { readonly label: string; readonly onBack: () => void; readonly current?: string }
  /** A step that opened with nothing before it has no way back, only its name. */
  | { readonly current: string };

/**
 * The row under the subject on a pushed step that has no input: the way back to the step before it, as an arrow and
 * that step's name, then where the user is. Either one steps back, as Esc does.
 */
function Trail({ trail }: { readonly trail: FrameTrail }) {
  const current = trail.current ? <span className="text-body-small font-medium text-ink">{trail.current}</span> : null;
  if (!("onBack" in trail)) return <div className="flex min-h-8 items-center px-2.5 pb-1">{current}</div>;
  return (
    <div className="flex min-h-8 items-center pr-1.5 pb-1 pl-1">
      <Button type="button" variant="ghost" size="icon-inline-sm" aria-label="Back" className="rounded-badge" onClick={trail.onBack}>
        <ArrowLeft aria-hidden className="size-[1.4rem]" />
      </Button>
      <button
        type="button"
        className="h-6 rounded-badge px-1 text-body-small text-muted transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        onClick={trail.onBack}
      >
        {trail.label}
      </button>
      {current ? <><span aria-hidden className="px-1 text-body-small text-muted">/</span>{current}</> : null}
    </div>
  );
}

const TEXT_BUTTON_CLASS = "shrink-0 rounded-sm px-1 text-caption text-muted hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus";

interface MoveMessageProps {
  readonly tone: "error" | "quiet";
  readonly children: ReactNode;
  /** The server's own words, behind Details. */
  readonly raw?: string | null;
  /** One action at the line's end, such as Retry. */
  readonly action?: { readonly label: string; readonly onClick: () => void };
}

/**
 * One line about what happened, with its control at the end: Details for the raw words, or one action. It sits under
 * the input, above the list, so the inputs and the row the user was on stay where they were.
 */
export function MoveMessage({ tone, children, raw = null, action }: MoveMessageProps) {
  const [open, setOpen] = useState(false);
  const rawId = useId();
  return (
    <div className="px-2 pt-0.5 pb-1.5">
      <div role={tone === "error" ? "alert" : "status"} className={cn("flex items-start gap-2 text-caption leading-4", tone === "error" ? "text-error" : "text-muted")}>
        <span className="flex size-4 shrink-0 items-center justify-center"><CircleAlert aria-hidden className="size-[1.4rem]" /></span>
        <span className="min-w-0 flex-1 select-text">{children}</span>
        {action ? (
          <button type="button" className={TEXT_BUTTON_CLASS} onMouseDown={(event) => event.preventDefault()} onClick={action.onClick}>
            {action.label}
          </button>
        ) : null}
        {raw ? (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={rawId}
            className={TEXT_BUTTON_CLASS}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setOpen((value) => !value)}
          >
            Details
          </button>
        ) : null}
      </div>
      {open && raw ? <p id={rawId} className="mt-1 ml-6 font-mono text-caption leading-4 break-words text-muted select-text">{raw}</p> : null}
    </div>
  );
}

/** A sentence that may name a path in the code font, which breaks after a separator and never inside a name. */
export function FailureSentence({ text }: { readonly text: FailureText }) {
  return (
    <>
      {text.lead}
      {text.path ? <>{" "}<span className="font-mono text-ink">{text.path.split(/(?<=[\\/])/).map((part, index) => <span key={`${index}:${part}`}>{part}<wbr /></span>)}</span></> : null}
      {text.tail}
    </>
  );
}

/** A field's message, with its paths and names in the code font. */
export function FieldSentence({ text }: { readonly text: FieldText }) {
  return (
    <>
      {text.map((part, index) => (typeof part === "string" ? <span key={`${index}:${part}`}>{part}</span> : <span key={`${index}:${part.code}`} className="font-mono whitespace-nowrap">{part.code}</span>))}
    </>
  );
}

function FailureMessage({ copy }: { readonly copy: FailureCopy }) {
  return (
    <MoveMessage key={copy.line.lead} tone="error" raw={copy.raw}>
      <FailureSentence text={copy.line} />
    </MoveMessage>
  );
}

/** Takes focus while a move runs, so a step whose button went away does not leave Esc and clicks outside the dialog. */
function useFocusWhileRunning<Element extends HTMLElement>(kind: "moving" | "copying") {
  const ref = useRef<Element>(null);
  // The status swaps from one element to another when the copy ends, and the new one has no focus yet.
  useEffect(() => ref.current?.focus(), [kind]);
  return ref;
}

function RunStatus({ run }: { readonly run: Extract<MoveRun, { kind: "moving" | "copying" }> }) {
  const labelId = useId();
  const statusRef = useFocusWhileRunning<HTMLParagraphElement>(run.kind);
  const progressRef = useFocusWhileRunning<HTMLDivElement>(run.kind);
  if (run.kind === "moving") {
    return (
      <p ref={statusRef} tabIndex={-1} role="status" className="flex flex-1 items-center justify-center gap-2 text-body-small text-ink outline-none">
        <Spinner size={16} className="text-ink" />
        Moving thread
      </p>
    );
  }
  return (
    <div ref={progressRef} tabIndex={-1} role="status" className="flex flex-1 items-center justify-center px-6 outline-none">
      <div className="flex w-full max-w-[42rem] items-center gap-2">
        <span id={labelId} className="shrink-0 text-body-small text-muted">{run.drive === null ? "Copying files" : `Copying to ${run.drive}`}</span>
        {/* The control border, not the hairline: the hairline is within 1.1:1 of the panel in both themes. */}
        <div
          role="progressbar"
          aria-labelledby={labelId}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={run.percent}
          aria-valuetext={`${run.percent}%`}
          className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-control-border"
        >
          <div className="h-full rounded-full bg-ink" style={{ width: `${run.percent}%` }} />
        </div>
        <span aria-hidden className="min-w-[3ch] shrink-0 text-right text-body-small text-ink tabular-nums">{run.percent}%</span>
      </div>
    </div>
  );
}

/**
 * Keeps the panel's height while a move runs. The list is replaced by a status, and a panel that shrank to it would
 * jump under the pointer for the length of the move.
 */
function useHeldHeight(running: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const height = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!running && ref.current) height.current = ref.current.offsetHeight;
  });
  return { ref, style: running && height.current ? { height: height.current } : undefined };
}

const CLOSE_HINTS: readonly PaletteHint[] = [{ keys: ["Esc"], label: "Close" }];

interface MoveStepFrameProps {
  readonly threadTitle: string;
  /** The input row of a list step. A step without one passes `trail` instead, or nothing at the root. */
  readonly input?: PaletteInputProps;
  /** The back row of a pushed step that has no input: the name of the step before it, and the way back. */
  readonly trail?: FrameTrail;
  readonly run: MoveRun;
  /** The step's own line about what is wrong or what it waits for. A failed run that leaves only closing takes its place. */
  readonly message: ReactNode;
  /** Keys under the rows. A step with its own `footer`, or none, leaves this out. */
  readonly hints?: readonly PaletteHint[];
  /** The step's own footer, with its actions. */
  readonly footer?: ReactNode;
  /** Puts the notice under the children instead of above them, for a step whose controls come first. */
  readonly noticeBelow?: boolean;
  /** The rows. They are not drawn while a move runs or after it ended where only closing is left. */
  readonly children: ReactNode;
}

/**
 * The frame every step shares: the subject line, the input row or the back row, one message line, the rows, and the
 * footer. A locked run swaps the rows for its status and takes the controls out of the head, so nothing looks pressable.
 */
export function MoveStepFrame({ threadTitle, input, trail, run, message, hints, footer, noticeBelow = false, children }: MoveStepFrameProps) {
  const locked = isLocked(run);
  const running = run.kind === "moving" || run.kind === "copying";
  const body = useHeldHeight(running);
  const notice = <RunNotice run={run} message={message} />;
  return (
    // The shell spaces its children by a hairline; one wrapper keeps the frame's own rhythm.
    <div className="flex min-h-0 flex-col">
      <Subject threadTitle={threadTitle} />
      <FrameHead input={input} trail={trail} locked={locked} />
      <div ref={body.ref} style={body.style} className="flex min-h-0 flex-col">
        {noticeBelow ? null : notice}
        {locked ? null : children}
        {noticeBelow ? notice : null}
      </div>
      <FrameFooter running={running} locked={locked} hints={hints} footer={footer} />
    </div>
  );
}

/** The input row of a list step, or the back row of a pushed one. A locked run keeps the input but takes its controls away. */
function FrameHead({ input, trail, locked }: Pick<MoveStepFrameProps, "input" | "trail"> & { readonly locked: boolean }) {
  if (input) return <PaletteInput {...(locked ? { ...input, readOnly: true, onBack: undefined, chip: undefined } : input)} />;
  return trail && !locked ? <Trail trail={trail} /> : null;
}

function FrameFooter({ running, locked, hints, footer }: { readonly running: boolean; readonly locked: boolean; readonly hints: readonly PaletteHint[] | undefined; readonly footer: ReactNode }) {
  if (running) return null;
  if (locked) return <PaletteFooterHints hints={CLOSE_HINTS} />;
  if (footer) return footer;
  return hints ? <PaletteFooterHints hints={hints} /> : null;
}

/**
 * A footer with its actions: a status or nothing at the left, the actions at the right. The confirm step takes no
 * hairline, because the space above it already separates it from the controls. A step that fills that space with a
 * form or a list draws the palette's own inset hairline instead (`divided`).
 */
export function MoveFooter({ left, divided = false, children }: { readonly left?: ReactNode; readonly divided?: boolean; readonly children: ReactNode }) {
  return (
    <div data-slot="palette-footer" className={cn("flex min-h-11 items-center justify-between gap-3 pr-1 pb-0.5 pl-2.5", divided && "mt-1 border-t border-border pt-2")}>
      <div className="flex min-w-0 items-center gap-2 text-body-small text-muted">{left}</div>
      <div className="ml-auto flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}

/**
 * What stands where the step's own line would: a failed run's line, or the status of one that is running. A failure the
 * user can retry keeps the step's line under it, because the rows still move and that line says what happens to the old folder.
 */
function RunNotice({ run, message }: { readonly run: MoveRun; readonly message: ReactNode }) {
  switch (run.kind) {
    case "failed":
      return (
        <>
          <FailureMessage copy={run.copy} />
          {run.closeOnly && run.copy.body ? <p className="px-2 py-3 text-body-small text-muted select-text"><FailureSentence text={run.copy.body} /></p> : null}
          {run.closeOnly ? null : message}
        </>
      );
    case "moving":
    case "copying":
      return <RunStatus run={run} />;
    case "idle":
      return message;
  }
}

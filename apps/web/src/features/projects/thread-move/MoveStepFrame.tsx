import { useEffect, useRef, type ReactNode } from "react";
import { ArrowLeft, CircleAlert } from "lucide-react";
import { PaletteFooterHints, type PaletteHint } from "@/components/palette/PaletteFooterHints";
import { Reveal } from "@/components/palette/motion/Reveal";
import { useFinishSequence } from "@/components/palette/motion/use-finish-sequence";
import { PaletteInput, type PaletteInputProps } from "@/components/palette/PaletteShell";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { DetailsButton, FailureDetails, OutcomeBlock } from "./MoveOutcome";
import { MoveTimeline } from "./MoveTimeline";
import type { MoveRun } from "./move-run";
import { closeMoveThreadDialog } from "./move-thread-store";
import type { FieldText } from "./new-project-fields";

/**
 * What is being moved: `Moving`, muted, then the thread's title. Every step opens with it, so a user who comes back to
 * an open dialog reads the subject first. The title fades at the edge instead of widening the panel.
 */
function Subject({ threadTitle, moved = false }: { readonly threadTitle: string; readonly moved?: boolean }) {
  return (
    <p data-view-part="subject" className="flex min-w-0 items-baseline gap-1.5 px-2.5 pt-1.5 pb-1 text-compact">
      <span data-subject-word className="shrink-0 text-muted">{moved ? "Moved" : "Moving"}</span>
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
  if (!("onBack" in trail)) return <div data-view-part="lead" className="flex min-h-8 items-center px-2.5 pb-1 max-[560px]:min-h-10">{current}</div>;
  return (
    <div data-view-part="lead" className="flex min-h-8 items-center pr-1.5 pb-1 pl-1 max-[560px]:min-h-10">
      <Button type="button" variant="ghost" size="icon-inline-sm" aria-label="Back" className="rounded-badge max-[560px]:size-8" onClick={trail.onBack}>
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
  /** One action at the line's end, such as Retry. */
  readonly action?: { readonly label: string; readonly onClick: () => void };
}

/**
 * One line about what a step needs, with its control at the end. It sits under the input, above the list, so the
 * inputs and the row the user was on stay where they were. A move that failed uses the outcome block instead.
 */
export function MoveMessage({ tone, children, action }: MoveMessageProps) {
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
      </div>
    </div>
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

interface MoveStepFrameProps {
  readonly threadTitle: string;
  /** The input row of a list step. A step without one passes `trail` instead, or nothing at the root. */
  readonly input?: PaletteInputProps;
  /** The back row of a pushed step that has no input: the name of the step before it, and the way back. */
  readonly trail?: FrameTrail;
  readonly run: MoveRun;
  /** The step's own line about what is wrong or what it waits for. */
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
 * footer. A running move swaps all of it for its timeline, and a failure that leaves only closing for its outcome.
 */
export function MoveStepFrame(props: MoveStepFrameProps) {
  const { threadTitle, run } = props;
  if (run.kind === "running" || run.kind === "finished") return <RunningFrame threadTitle={threadTitle} run={run} />;
  if (run.kind === "failed" && run.closeOnly) return <ClosedFrame threadTitle={threadTitle} run={run} />;
  // The wrapper is always there, so a failure that goes keeps the step under it: the outcome closes in place.
  return <FailureDetails copy={run.kind === "failed" ? run.copy : null}><StepBody {...props} /></FailureDetails>;
}

function StepBody({ threadTitle, input, trail, run, message, hints, footer, noticeBelow = false, children }: MoveStepFrameProps) {
  const notice = run.kind === "failed"
    ? <><OutcomeBlock copy={run.copy} />{message}</>
    : message;
  return (
    // The shell spaces its children by a hairline; one wrapper keeps the frame's own rhythm.
    <div className="flex min-h-0 flex-col">
      <Subject threadTitle={threadTitle} />
      {input ? <PaletteInput {...input} /> : trail ? <Trail trail={trail} /> : null}
      <div className="flex min-h-0 flex-col">
        {noticeBelow ? null : notice}
        {children}
        {noticeBelow ? notice : null}
      </div>
      {footer ?? (hints ? <PaletteFooterHints hints={hints} /> : null)}
    </div>
  );
}

/**
 * A footer with its actions: Details or a status at the left, the actions at the right. The confirm step takes no
 * hairline, because the space above it already separates it from the controls. A step that fills that space with a
 * form or a list draws the palette's own inset hairline instead (`divided`).
 */
export function MoveFooter({ left, divided = false, children }: { readonly left?: ReactNode; readonly divided?: boolean; readonly children: ReactNode }) {
  return (
    <div data-slot="palette-footer" className={cn("flex min-h-11 items-center justify-between gap-3 pr-1 pb-0.5 pl-2.5 max-[560px]:min-h-14", divided && "mt-1 border-t border-border pt-2")}>
      <div className="flex min-w-0 items-center gap-2 text-body-small text-muted">
        <DetailsButton />
        {left}
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}

/** `Move to <name>`, with the name in the project slot's amber and no underline, because nothing here is pressable. */
function RunHeading({ destination, moved = false, tight = false }: { readonly destination: string | null; readonly moved?: boolean; readonly tight?: boolean }) {
  const name = destination ?? "a new project";
  const words = moved ? "Moved to" : "Move to";
  return (
    // The flex row drops the space between the two spans from the accessible name, so the heading states it whole.
    <h2 data-palette-heading aria-label={`${words} ${name}`} className={cn("mt-3 flex h-6 min-w-0 items-baseline text-lg font-semibold text-ink", tight ? "mb-1" : "mb-4")}>
      <span data-heading-word className="shrink-0">{words}&nbsp;</span>
      <span className="text-fade text-primary">{name}</span>
    </h2>
  );
}

/**
 * The running view: the subject, `Move to <name>`, and the steps. Nothing on it can be pressed except Cancel, which
 * the copy offers until it ends. Focus sits on Cancel, or on the steps once Cancel is gone, so Esc and clicks outside
 * keep reaching the dialog after the controls that had focus are gone.
 */
function RunningFrame({ threadTitle, run }: { readonly threadTitle: string; readonly run: Extract<MoveRun, { kind: "running" | "finished" }> }) {
  const frameRef = useRef<HTMLDivElement>(null);
  const stepsRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const cancel = run.kind === "running" ? run.cancel : null;
  const cancellable = cancel !== null;
  useEffect(() => (cancelRef.current ?? stepsRef.current)?.focus(), [cancellable]);
  // A move that ended shows its checks, then the words change and the palette goes.
  const moved = useFinishSequence(run.kind === "finished", frameRef, closeMoveThreadDialog);
  return (
    <div ref={frameRef} className="flex min-h-0 flex-col">
      <Subject threadTitle={threadTitle} moved={moved} />
      <div ref={stepsRef} tabIndex={-1} className="px-2.5 pt-1 pb-1.25 outline-none">
        <RunHeading destination={run.destination} moved={moved} />
        <MoveTimeline steps={run.steps} />
      </div>
      {cancel ? (
        <Reveal>
          <MoveFooter>
            {/* The label, not the button's hover box, lines up with the right edge of the other footers' buttons. */}
            <Button ref={cancelRef} type="button" variant="ghost" className="-mr-2 h-8 px-2 text-muted hover:text-ink max-[560px]:h-10" onClick={cancel}>Cancel</Button>
          </MoveFooter>
        </Reveal>
      ) : null}
    </div>
  );
}

/** A move that ended where only closing is left: what the user asked for, what happened, and Close. */
function ClosedFrame({ threadTitle, run }: { readonly threadTitle: string; readonly run: Extract<MoveRun, { kind: "failed" }> }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => closeRef.current?.focus(), []);
  return (
    <FailureDetails copy={run.copy}>
      <div className="flex min-h-0 flex-col">
        <Subject threadTitle={threadTitle} />
        <div className="px-2.5 pt-1">
          <RunHeading destination={run.destination} tight />
        </div>
        <OutcomeBlock copy={run.copy} />
        <MoveFooter>
          <Button ref={closeRef} type="button" variant="secondary" className="max-[560px]:h-10" onClick={closeMoveThreadDialog}>Close</Button>
        </MoveFooter>
      </div>
    </FailureDetails>
  );
}

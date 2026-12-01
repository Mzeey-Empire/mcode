import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { CircleAlert } from "lucide-react";
import { PaletteFooterHints, type PaletteHint } from "@/components/palette/PaletteFooterHints";
import { PaletteInput, type PaletteInputProps } from "@/components/palette/PaletteShell";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import type { FailureCopy, FailureText } from "./move-failure-copy";
import { isLocked, type MoveRun } from "./move-run";

/**
 * What the dialog is for, in ink, then the thread it moves, muted. A user who comes back to an open dialog reads the
 * job first. The title fades at the edge instead of widening the panel.
 */
function JobLine({ job, threadTitle }: { readonly job: string; readonly threadTitle: string }) {
  return (
    <p className="min-w-0 px-2 pt-0.5 pb-0.5 text-caption text-muted">
      <span className="block text-fade">
        <b className="mr-1 font-medium text-ink">{job}</b>
        {threadTitle}
      </span>
    </p>
  );
}

// Enter on a focused control would reach cmdk's root, which acts on the highlighted row.
function keepOffRows(event: KeyboardEvent): void {
  if (event.key === "Enter" || event.key === " ") event.stopPropagation();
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
          <button type="button" className={TEXT_BUTTON_CLASS} onMouseDown={(event) => event.preventDefault()} onKeyDown={keepOffRows} onClick={action.onClick}>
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
            onKeyDown={keepOffRows}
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

function FailureMessage({ copy }: { readonly copy: FailureCopy }) {
  return (
    <MoveMessage key={copy.line.lead} tone="error" raw={copy.raw}>
      <FailureSentence text={copy.line} />
    </MoveMessage>
  );
}

function RunStatus({ run }: { readonly run: Extract<MoveRun, { kind: "moving" | "copying" }> }) {
  const labelId = useId();
  if (run.kind === "moving") {
    return (
      <p role="status" className="flex flex-1 items-center justify-center gap-2 text-body-small text-ink">
        <Spinner size={16} className="text-ink" />
        Moving thread
      </p>
    );
  }
  return (
    <div role="status" className="flex flex-1 items-center justify-center px-6">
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
  readonly job: string;
  readonly threadTitle: string;
  readonly input: PaletteInputProps;
  readonly run: MoveRun;
  /** The step's own line about what is wrong or what it waits for. A failed run's line takes its place. */
  readonly message: ReactNode;
  readonly hints: readonly PaletteHint[];
  /** The rows. They are not drawn while a move runs or after it ended where only closing is left. */
  readonly children: ReactNode;
}

/**
 * The frame every step shares: the job line, the input row, one message line, the rows, and the key hints. A locked
 * run swaps the rows for its status and takes the controls out of the input row, so nothing looks pressable.
 */
export function MoveStepFrame({ job, threadTitle, input, run, message, hints, children }: MoveStepFrameProps) {
  const locked = isLocked(run);
  const running = run.kind === "moving" || run.kind === "copying";
  const body = useHeldHeight(running);
  const frameInput = locked ? { ...input, readOnly: true, onBack: undefined, chip: undefined } : input;
  return (
    <>
      <JobLine job={job} threadTitle={threadTitle} />
      <PaletteInput {...frameInput} />
      <div ref={body.ref} style={body.style} className="flex min-h-0 flex-col">
        <RunNotice run={run} message={message} />
        {locked ? null : children}
      </div>
      {running ? null : <PaletteFooterHints hints={locked ? CLOSE_HINTS : hints} />}
    </>
  );
}

/** What stands where the step's own line would: a failed run's line, or the status of one that is running. */
function RunNotice({ run, message }: { readonly run: MoveRun; readonly message: ReactNode }) {
  switch (run.kind) {
    case "failed":
      return (
        <>
          <FailureMessage copy={run.copy} />
          {run.closeOnly && run.copy.body ? <p className="px-2 py-3 text-body-small text-muted select-text"><FailureSentence text={run.copy.body} /></p> : null}
        </>
      );
    case "moving":
    case "copying":
      return <RunStatus run={run} />;
    case "idle":
      return message;
  }
}

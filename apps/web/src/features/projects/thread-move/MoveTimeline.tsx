import { cn } from "@/lib/utils";
import type { RunStep } from "./move-run";

const STATE_PREFIX: Record<RunStep["state"], string> = {
  running: "In progress: ",
  done: "Done: ",
  todo: "Not started: ",
};

/**
 * One node family: a 14px ring with a 1.5px stroke. Done adds a check and takes the muted ink, the running step
 * carries an ink arc over the ring's track, and a step not started is the bare track. The arc does not turn here;
 * the palette's motion belongs to the transitions, and a still arc costs no repaint while the copy runs.
 */
function StepNode({ state }: { readonly state: RunStep["state"] }) {
  return (
    <span aria-hidden className="relative -mx-px my-0.5 flex size-4 items-center justify-center rounded-full bg-panel">
      <svg viewBox="0 0 14 14" className="size-3.5 shrink-0 overflow-visible fill-none stroke-[1.5] [stroke-linecap:round] [stroke-linejoin:round]">
        <circle cx="7" cy="7" r="6.25" className={state === "done" ? "stroke-muted" : "stroke-control-border"} />
        {state === "running" ? <circle cx="7" cy="7" r="6.25" strokeDasharray="13.1 26.2" className="stroke-ink" /> : null}
        {state === "done" ? <path d="M4.6 7.2 6.3 8.9 9.5 5.4" className="stroke-muted" /> : null}
      </svg>
    </span>
  );
}

function CopyProgress({ percent }: { readonly percent: number }) {
  return (
    <span
      role="progressbar"
      aria-label="Copy progress"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      aria-valuetext={`${percent}%`}
      className="mt-1.5 block h-0.5 overflow-hidden rounded-full bg-border"
    >
      <span className="block h-full rounded-full bg-muted" style={{ width: `${percent}%` }} />
    </span>
  );
}

function StepRow({ step, last }: { readonly step: RunStep; readonly last: boolean }) {
  return (
    <li className={cn("relative grid grid-cols-[14px_minmax(0,1fr)] gap-x-2", last ? "" : "pb-3.5", step.state === "running" ? "text-ink" : "text-muted")}>
      {/* The rail runs from under this step's ring to the next one; the stretch below a finished step takes the muted ink. */}
      {last ? null : <span aria-hidden className={cn("absolute top-[21px] bottom-px left-[6.5px] w-px", step.state === "done" ? "bg-muted" : "bg-control-border")} />}
      <StepNode state={step.state} />
      <span className="block min-w-0">
        <span className="sr-only">{STATE_PREFIX[step.state]}</span>
        <span className={cn("flex items-baseline justify-between gap-2 text-body-small", step.state === "running" && "font-medium")}>
          <span className="min-w-0 text-fade">{step.label}</span>
          {step.percent === undefined ? null : <span aria-hidden className="shrink-0 text-caption font-normal text-muted tabular-nums">{step.percent}%</span>}
        </span>
        {step.percent === undefined ? null : <CopyProgress percent={step.percent} />}
      </span>
    </li>
  );
}

/**
 * The steps of a running move as a vertical timeline. Only the running step is ink. The nodes sit on the confirm
 * step's grid: their centre is on the centre of the trigger icon, and a label starts where the trigger's text does.
 */
export function MoveTimeline({ steps }: { readonly steps: readonly RunStep[] }) {
  return (
    <ol aria-label="Progress" aria-live="polite" className="m-0 list-none p-0">
      {steps.map((step, index) => (
        <StepRow key={step.id} step={step} last={index === steps.length - 1} />
      ))}
    </ol>
  );
}

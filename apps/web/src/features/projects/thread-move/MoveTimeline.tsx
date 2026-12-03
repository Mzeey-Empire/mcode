import { useRef, type RefObject } from "react";
import { FadePresence, Reveal } from "@/components/palette/motion/Reveal";
import { useSmoothedProgress } from "@/components/palette/motion/use-smoothed-progress";
import { cn } from "@/lib/utils";
import type { RunStep } from "./move-run";

const STATE_PREFIX: Record<RunStep["state"], string> = {
  running: "In progress: ",
  done: "Done: ",
  todo: "Not started: ",
};

/** The fade a ring takes when its step starts or finishes: the rings sit stacked and trade places. */
const RING_CLASS = "absolute top-px left-px size-3.5 shrink-0 overflow-visible fill-none stroke-[1.5] [stroke-linecap:round] [stroke-linejoin:round] transition-opacity duration-(--duration-fast) ease-(--ease-standard)";

/**
 * One node family: a 14px ring with a 1.5px stroke. The three states are stacked rings, and a step's state shows one,
 * so a change is a crossfade and not a re-render. Done adds a check and takes the muted ink, the running step carries
 * an ink arc over the ring's track, and a step not started is the bare track. Only the arc turns, as a layer of its
 * own, so a running step costs no repaint; reduced motion stops it. The folder check borrows the running ring, so
 * one spinner serves the dialog.
 */
export function StepNode({ state }: { readonly state: RunStep["state"] }) {
  return (
    <span aria-hidden className="relative -mx-px my-0.5 flex size-4 items-center justify-center rounded-full bg-panel">
      <svg viewBox="0 0 14 14" className={cn(RING_CLASS, state === "todo" ? "opacity-100" : "opacity-0")}>
        <circle cx="7" cy="7" r="6.25" className="stroke-control-border" />
      </svg>
      <svg viewBox="0 0 14 14" className={cn(RING_CLASS, "animate-spin motion-reduce:animate-none", state === "running" ? "opacity-100" : "opacity-0")}>
        <circle cx="7" cy="7" r="6.25" className="stroke-control-border" />
        <circle cx="7" cy="7" r="6.25" strokeDasharray="13.1 26.2" className="stroke-ink" />
      </svg>
      <svg viewBox="0 0 14 14" className={cn(RING_CLASS, state === "done" ? "opacity-100" : "opacity-0")}>
        <circle cx="7" cy="7" r="6.25" className="stroke-muted" />
        <path d="M4.6 7.2 6.3 8.9 9.5 5.4" className="stroke-muted" />
      </svg>
    </span>
  );
}

function CopyProgress({ percent, barRef }: { readonly percent: number; readonly barRef: RefObject<HTMLSpanElement | null> }) {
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
      {/* Its width belongs to useSmoothedProgress, which eases it from frame to frame. */}
      <span ref={barRef} className="block h-full rounded-full bg-muted" />
    </span>
  );
}

function StepRow({ step, last }: { readonly step: RunStep; readonly last: boolean }) {
  const barRef = useRef<HTMLSpanElement>(null);
  const percentRef = useRef<HTMLSpanElement>(null);
  useSmoothedProgress(step.percent ?? null, barRef, percentRef);
  return (
    <li className={cn("relative grid grid-cols-[14px_minmax(0,1fr)] gap-x-2 transition-colors duration-(--duration-standard) ease-(--ease-standard)", last ? "" : "pb-3.5", step.state === "running" ? "text-ink" : "text-muted")}>
      {/* The rail runs from under this step's ring to the next one. Its muted fill grows down it once this step is done. */}
      {last ? null : (
        <>
          <span aria-hidden className="absolute top-[21px] bottom-px left-[6.5px] w-px bg-control-border" />
          <span
            aria-hidden
            className={cn(
              "absolute top-[21px] bottom-px left-[6.5px] w-px origin-top bg-muted transition-transform duration-(--duration-standard) ease-(--ease-standard) motion-reduce:transition-none",
              step.state === "done" ? "scale-y-100" : "scale-y-0",
            )}
          />
        </>
      )}
      <StepNode state={step.state} />
      <span className="block min-w-0">
        <span className="sr-only">{STATE_PREFIX[step.state]}</span>
        <span className={cn("flex items-baseline justify-between gap-2 text-body-small", step.state === "running" && "font-medium")}>
          <span className="min-w-0 text-fade">{step.label}</span>
          {step.percent === undefined ? null : <FadePresence><span ref={percentRef} aria-hidden className="shrink-0 text-caption font-normal text-muted tabular-nums" /></FadePresence>}
        </span>
        {step.percent === undefined ? null : <Reveal><CopyProgress percent={step.percent} barRef={barRef} /></Reveal>}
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

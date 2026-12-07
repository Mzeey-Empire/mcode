import type { LaunchState } from "@mcode/contracts/launch";
import type { CSSProperties, Ref } from "react";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { FailureView, type FailureControls } from "./LaunchFailure";
import { describePullRequestLinkRepair } from "./link-repair-summary";

/** A launch state the card can show. "ready" has no content of its own: the card holds its last content and leaves. */
export type LaunchCardState = Exclude<LaunchState, { kind: "ready" }>;

const STAGE_LABEL = {
  saving: "Saving a copy of your data",
  applying: "Applying changes",
  repairing: "Repairing PR links",
  checking: "Checking",
} as const;

function fillFraction(done: number, total: number): number {
  return total > 0 ? Math.min(1, done / total) : 0;
}

interface LaunchCardProps {
  readonly state: LaunchCardState;
  readonly controls: FailureControls;
  /** True once the desktop reports ready: the card fades out before its window closes. */
  readonly leaving?: boolean;
  /** The card's own element, so the surface can measure it for the window. */
  readonly ref?: Ref<HTMLElement>;
}

function progressLabel(state: Exclude<LaunchCardState, { kind: "failed" }>): string {
  if (state.kind === "updating") return STAGE_LABEL[state.stage];
  return state.kind === "updated" ? describePullRequestLinkRepair(state.pullRequestLinks) : "Starting";
}

function ProgressView({ state }: { readonly state: Exclude<LaunchCardState, { kind: "failed" }> }) {
  const updating = state.kind === "updating";
  const hasBar = state.kind !== "starting";
  // A finished update has no count of its own: its bar is simply full.
  const done = updating ? state.done : 1;
  const total = updating ? state.total : 1;
  return (
    <>
      <h1 className="text-lg font-semibold">Mcode is updating your data</h1>
      <div className="mt-4 flex flex-col gap-2">
        <div
          role="progressbar"
          aria-label="Changes applied"
          aria-valuemin={hasBar ? 0 : undefined}
          aria-valuemax={hasBar ? total : undefined}
          aria-valuenow={hasBar ? done : undefined}
          className="h-1.5 overflow-hidden rounded-[9999px] bg-[color-mix(in_oklch,var(--control-border)_70%,transparent)]"
        >
          {/* A full-width fill slides in under the track's rounded clip, so progress moves by transform and costs no layout. */}
          <div
            className="h-full w-full rounded-[9999px] bg-ink [transform:translateX(calc((var(--p)-1)*100%))] [transition-property:transform] duration-(--duration-standard) ease-(--ease-standard) motion-reduce:transition-none"
            style={{ "--p": hasBar ? fillFraction(done, total) : 0 } as CSSProperties}
          />
        </div>
        <p className="flex justify-between gap-4 text-body-small text-muted">
          <span>{progressLabel(state)}</span>
          {updating ? (
            <span className="font-mono tabular-nums [font-variant-ligatures:none]">{done} of {total}</span>
          ) : state.kind === "starting" ? (
            <Spinner size={16} aria-label="Starting" />
          ) : null}
        </p>
      </div>
    </>
  );
}

/**
 * Draws the launch state the desktop sends: the stage label, the count and the bar while it starts or updates, and
 * the failure card when it could not start.
 */
export function LaunchCard({ state, controls, leaving = false, ref }: LaunchCardProps) {
  return (
    <section
      ref={ref}
      aria-label="Mcode launch window"
      role={state.kind === "failed" ? "alert" : undefined}
      className={cn(
        "flex w-[48rem] max-w-full flex-col rounded-lg border border-border bg-panel p-5 text-ink shadow-dialog [-webkit-app-region:drag]",
        "max-[520px]:w-full max-[520px]:rounded-none max-[520px]:border-0 max-[520px]:shadow-none",
        "data-[scrolling]:max-h-screen",
        "transition-opacity duration-(--duration-fast) ease-(--ease-standard)",
        leaving
          ? "opacity-0"
          : "animate-in fade-in fill-mode-backwards duration-(--duration-overlay) ease-(--ease-standard) motion-reduce:duration-(--duration-fast)",
      )}
    >
      {state.kind === "failed" ? <FailureView failure={state.failure} fix={state.fix} controls={controls} /> : <ProgressView state={state} />}
    </section>
  );
}

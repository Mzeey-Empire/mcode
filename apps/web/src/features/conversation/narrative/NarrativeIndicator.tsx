import { cn } from "@/lib/utils";
import { Spinner } from "@/components/ui/spinner";
import { StackedLayersIcon, stackedLayersIconClassName } from "@/components/ui/StackedLayersIcon";
import type { RunStatus } from "./run-status";

/** Props for {@link NarrativeIndicator}: step count and run status. The turn's clock lives in its work fold. */
interface NarrativeIndicatorProps {
  /** Total number of steps executed so far in this agent turn. */
  stepCount: number;
  /** Label and icon chosen by `deriveRunStatus`. */
  status: RunStatus;
}

/** Shared activity glyph for live narrative rows. */
export function RunStatusIcon({ icon }: { icon: RunStatus["icon"] }) {
  if (icon === "dot") {
    // The 14px slot of every other status icon, so a held row's text starts where a running row's does.
    return (
      <span className="flex size-3.5 shrink-0 items-center justify-center" data-run-status-icon="dot">
        <span className="size-2 rounded-full bg-primary" />
      </span>
    );
  }
  if (icon === "spinner") {
    // D5 keeps spinners on the 12/16 scale, so the 12px spinner sits centred in the 14px icon slot.
    return (
      <span className="flex size-3.5 shrink-0 items-center justify-center text-muted" data-run-status-icon="spinner">
        <Spinner size={12} />
      </span>
    );
  }
  return (
    <StackedLayersIcon
      animated
      className={stackedLayersIconClassName(true)}
      data-run-status-icon="layers"
    />
  );
}

/**
 * Bottom bar of the narrative flow: step count and run status label.
 *
 * Example outputs:
 *   6 steps · Thinking
 *   5 steps · Running bun run lint
 *   Stopping
 *
 * The transcript drops the turn's item in the same render that settles it.
 * Unfinished delegated tasks can keep a separate wait without steps.
 */
export function NarrativeIndicator({
  stepCount,
  status,
}: NarrativeIndicatorProps) {
  // The turn is held on the user, so its step count is not what they need to see.
  const waiting = status.icon === "dot";

  return (
    <div
      className="mt-2 flex h-6 items-center gap-1.5 pl-2 text-xs"
      data-state="running"
    >
      <RunStatusIcon icon={status.icon} />
      {!waiting && stepCount > 0 && (
        <span className="shrink-0 text-muted">
          {stepCount} {stepCount === 1 ? "step" : "steps"} ·
        </span>
      )}
      <span className={cn("min-w-0 text-fade", waiting ? "text-muted" : "font-medium text-ink")}>{status.label}</span>
    </div>
  );
}

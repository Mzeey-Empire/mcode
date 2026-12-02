import type { PullRequestSummary } from "@mcode/contracts/pull-requests";
import { cn } from "@/lib/utils";

const checkPresentation = {
  passing: { label: "Checks passing", tone: "bg-[var(--diff-add-strong)]/70" },
  failing: {
    label: "Checks failing",
    tone: "bg-[var(--diff-remove-strong)]/75",
  },
  pending: { label: "Checks pending", tone: "bg-primary/75" },
  neutral: { label: "Checks neutral", tone: "bg-muted/55" },
  unknown: { label: "Checks unavailable", tone: "bg-muted/35" },
} as const;

/**
 * The one place a pull request row renders its check result. The shared check
 * element (ticket 03: fail and running icons with bare counts) replaces this
 * body without touching the row layout.
 */
export function PullRequestRowChecks({
  checks,
}: {
  checks: PullRequestSummary["checks"];
}) {
  const presentation = checkPresentation[checks.state];
  return (
    <span
      role="img"
      aria-label={presentation.label}
      className="flex size-4 items-center justify-center"
    >
      <span className={cn("size-1.5 rounded-full", presentation.tone)} />
    </span>
  );
}

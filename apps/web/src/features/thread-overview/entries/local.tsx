import { WorktreeModeIcon } from "@/components/icons/WorktreeModeIcon";
import { Button } from "@/components/ui/button";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { OverviewSideMenu } from "@/features/thread-overview/overview-side-menu";
import type { OverviewSubject } from "@/features/thread-overview/overview-subject";
import { useOverviewContext } from "@/features/thread-overview/overview-state";
import { createOverviewEntryState } from "@/features/thread-overview/overview-entry-state";
import { isDetachedCheckout, resolveThreadCheckoutLabel } from "@/lib/checkout-label";
import { cn } from "@/lib/utils";
import { type Thread } from "@/transport";
import { Check, ChevronDown, Copy, Laptop } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { OVERVIEW_ROW_CLASS, OverviewRowIcon } from "@/features/thread-overview/overview-row";

type LocalCopyTarget = "path" | "branch";

/** Formats the local-checkout row label for assistive technology. */
function localCheckoutAriaLabel(modeLabel: string, dirPath: string | null): string {
  return dirPath ? `${modeLabel}, ${dirPath}` : modeLabel;
}

/** Returns the label and icon for the active thread checkout mode. */
function getThreadOverviewLocalMode(thread: Thread) {
  if (thread.mode === "worktree") return { label: "Worktree", Icon: WorktreeModeIcon };
  return { label: "Direct", Icon: Laptop };
}

interface ThreadOverviewLocalMenuProps {
  /** "Worktree path" for a worktree thread; a Direct thread works in the project checkout itself. */
  pathLabel: string;
  worktreePath: string | null;
  branch: string;
  /** False for a detached checkout, whose label is a description and not a ref to paste. */
  branchCopyable: boolean;
}

function ThreadOverviewLocalMenu({ pathLabel, worktreePath, branch, branchCopyable }: ThreadOverviewLocalMenuProps) {
  const [copied, setCopied] = useState<LocalCopyTarget | null>(null);

  const copyValue = useCallback(async (target: LocalCopyTarget, value: string) => {
    await navigator.clipboard?.writeText(value);
    setCopied(target);
    window.setTimeout(() => setCopied(null), 1500);
  }, []);

  return (
    <div data-testid="thread-overview-local-popover" className="p-2">
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5">
          <span className="min-w-0">
            <span className="block text-body-small font-medium text-ink">{pathLabel}</span>
            <span
              data-testid="thread-overview-local-path"
              className="block max-w-56 text-fade font-mono text-body-small text-muted"
            >
              {worktreePath ?? "Unavailable"}
            </span>
          </span>
          <Button
            variant="ghost"
            size="icon-compact"
            type="button"
            aria-label={`Copy ${pathLabel.toLowerCase()}`}
            disabled={!worktreePath}
            onClick={() => {
              if (worktreePath) void copyValue("path", worktreePath);
            }}
            className="shrink-0"
          >
            {copied === "path" ? <Check className="size-4.5" /> : <Copy className="size-4.5" />}
          </Button>
        </div>

        <div className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5">
          <span className="min-w-0">
            <span className="block text-body-small font-medium text-ink">Branch</span>
            <span
              data-testid="thread-overview-local-branch"
              className="block max-w-56 text-fade font-mono text-body-small text-muted"
            >
              {branch}
            </span>
          </span>
          {branchCopyable ? (
            <Button
              variant="ghost"
              size="icon-compact"
              type="button"
              aria-label="Copy branch"
              onClick={() => void copyValue("branch", branch)}
              className="shrink-0"
            >
              {copied === "branch" ? <Check className="size-4.5" /> : <Copy className="size-4.5" />}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** Preserves the parent-owned local-menu choice across overview closes. */
export const { Provider: LocalEntryState, useEntryState: useLocalEntryState } = createOverviewEntryState(function useLocalMenuState() {
  return useState(false);
});

function LocalEntry({ thread }: { thread: Thread }) {
  const { dirPath } = useOverviewContext();
  const [localOpen, setLocalOpen] = useLocalEntryState();
  const localRowRef = useRef<HTMLButtonElement>(null);
  const { label: modeLabel, Icon: LocalModeIcon } = getThreadOverviewLocalMode(thread);
  const checkoutLabel = resolveThreadCheckoutLabel(thread);
  return (<Popover open={localOpen} onOpenChange={setLocalOpen}>
    <PopoverTrigger
      ref={localRowRef}
      render={
        <Button
          variant="ghost"
          size="compact"
          type="button"
          data-testid="thread-overview-local"
          aria-label={localCheckoutAriaLabel(modeLabel, dirPath)}
          className={cn(
            OVERVIEW_ROW_CLASS,
            "justify-between",
            localOpen && "bg-hover text-ink",
          )}
        >
          <span className="flex min-w-0 items-center gap-2">
            <OverviewRowIcon>
              <LocalModeIcon data-testid="thread-overview-local-mode-icon" />
            </OverviewRowIcon>
            <span className="text-fade font-medium">{modeLabel}</span>
          </span>
          <ChevronDown
            aria-hidden
            className={cn(
              "-mr-0.5 size-4.5 shrink-0 text-muted transition-transform duration-150",
              localOpen && "rotate-180",
            )}
          />
        </Button>
      }
    />
    <OverviewSideMenu rowRef={localRowRef} className="w-80">
      <ThreadOverviewLocalMenu pathLabel={thread.mode === "worktree" ? "Worktree path" : "Path"} worktreePath={dirPath} branch={checkoutLabel} branchCopyable={!isDetachedCheckout(thread)} />
    </OverviewSideMenu>
  </Popover>);
}

/** Local block in the thread overview, preserving its existing row position. */
export function LocalEntryBlock({ subject }: { subject: OverviewSubject }) {
  return subject.kind === "thread" ? <LocalEntry thread={subject.thread} /> : null;
}

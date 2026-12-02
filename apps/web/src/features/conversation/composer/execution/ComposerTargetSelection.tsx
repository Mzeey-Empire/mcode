import { useState } from "react";
import { ChevronDown, GitBranch, GitFork, GitPullRequest, TriangleAlert, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { PICKER_PANEL_CLASS } from "@/components/ui/picker";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { BranchTargetPicker } from "./BranchTargetPicker";
import { StartFromOriginSwitch } from "./StartFromOriginSwitch";
import type { ComposerMode } from "./composer-mode";
import { targetLabelText } from "./new-thread-target-copy";
import { TARGET_TRIGGER_CLASS } from "./target-trigger";
import type { ForkSourceThread } from "./useTargetBranch";
import {
  useForkTargetSelection,
  useNewThreadTargetSelection,
  type ComposerTargetScope,
  type ComposerTargetSelectionProps,
  type ComposerTargetSelectionState,
  type TargetPick,
} from "./useComposerTargetSelection";

export type { ComposerTargetSelectionProps, ComposerTargetScope };

/** Renders branch, pull-request, and worktree choices for new-thread and fork flows in a git project. */
export function ComposerTargetSelection(props: ComposerTargetSelectionProps) {
  if (props.scope === "new-thread") {
    return <NewThreadTargetSelection workspaceId={props.workspaceId} mode={props.mode} />;
  }
  return <ForkTargetSelection sourceThread={props.sourceThread} mode={props.mode} />;
}

function NewThreadTargetSelection({ workspaceId, mode }: { workspaceId: string | undefined; mode: ComposerMode }) {
  return <TargetTriggers selection={useNewThreadTargetSelection(workspaceId, mode)} />;
}

function ForkTargetSelection({ sourceThread, mode }: { sourceThread: ForkSourceThread | undefined; mode: ComposerMode }) {
  return <TargetTriggers selection={useForkTargetSelection(sourceThread, mode)} />;
}

function TargetTriggers({ selection }: { selection: ComposerTargetSelectionState }) {
  const { workspaceId, contextThreadId, target, baseBranch } = selection;
  if (!workspaceId) return null;
  return (
    <>
      <TargetTrigger pick={target} workspaceId={workspaceId} threadId={contextThreadId} testId="composer-branch-trigger" />
      {baseBranch ? (
        <TargetTrigger
          pick={baseBranch}
          workspaceId={workspaceId}
          threadId={contextThreadId}
          testId="composer-base-branch-trigger"
        />
      ) : null}
    </>
  );
}

interface TargetTriggerProps {
  pick: TargetPick;
  workspaceId: string;
  threadId: string | undefined;
  testId: string;
}

const STALE_PICK_CLASS = "bg-error/15 text-error hover:bg-error/20 hover:text-error data-[popup-open]:bg-error/20";
/** A picked pull request is a pill like a filter chip, in ink rather than the rail's muted text. */
const PICKED_PILL_CLASS = "rounded-full pl-2.5 text-compact font-normal text-ink";
const STALE_PILL_CLASS = "rounded-full pl-2.5 text-compact font-normal";

/** The trigger's face: a branch or worktree, a picked pull request, or a pick that must be made again. */
function triggerButton(pick: TargetPick, testId: string) {
  const picked = pick.pullRequest;
  const Icon = pick.list === "worktrees" ? GitFork : picked ? GitPullRequest : GitBranch;
  if (picked?.problem) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="compact"
        data-testid={testId}
        aria-label={`Pull request ${picked.problem.message.replace(/\.$/, "")}`}
        className={cn(TARGET_TRIGGER_CLASS, STALE_PICK_CLASS, STALE_PILL_CLASS, "min-w-0 shrink")}
      >
        <TriangleAlert className="size-3.5" aria-hidden />
        <span className="min-w-0 font-mono text-fade">#{picked.number}</span>
        <ChevronDown className="size-3" aria-hidden />
      </Button>
    );
  }
  return (
    <Button type="button" variant="ghost" size="compact" data-testid={testId} className={cn(TARGET_TRIGGER_CLASS, "min-w-0 shrink", picked && PICKED_PILL_CLASS)}>
      <Icon className="size-3.5" aria-hidden />
      <span className="min-w-0 text-fade">{targetLabelText(pick.label)}</span>
      <ChevronDown className="size-3" aria-hidden />
    </Button>
  );
}

/** Opens the picker; a pick that must be made again also says why on hover. */
function PickerTrigger({ pick, testId }: { pick: TargetPick; testId: string }) {
  const trigger = <PopoverTrigger render={triggerButton(pick, testId)} />;
  const problem = pick.pullRequest?.problem;
  if (!problem) return trigger;
  return (
    <Tooltip>
      <TooltipTrigger render={trigger} />
      <TooltipContent>{problem.message}</TooltipContent>
    </Tooltip>
  );
}

function TargetTrigger({ pick, workspaceId, threadId, testId }: TargetTriggerProps) {
  const [open, setOpen] = useState(false);
  const picked = pick.pullRequest;
  return (
    <span className={cn("inline-flex min-w-0 shrink items-center", picked && !picked.problem && "rounded-full bg-hover")}>
      <Popover open={open} onOpenChange={setOpen}>
        <PickerTrigger pick={pick} testId={testId} />
        {/* Triggers are right-pinned and grow leftward, so end alignment keeps the panel still when the label changes. */}
        <PopoverContent align="end" side="top" sideOffset={4} className={PICKER_PANEL_CLASS}>
          <BranchTargetPicker
            workspaceId={workspaceId}
            threadId={threadId}
            list={pick.list}
            value={pick.value}
            footer={pick.origin ? <StartFromOriginSwitch origin={pick.origin} /> : undefined}
            onSelect={(next) => {
              pick.select(next);
              setOpen(false);
            }}
          />
        </PopoverContent>
      </Popover>
      {picked && !picked.problem ? <RemovePullRequestButton number={picked.number} onRemove={picked.clear} /> : null}
    </span>
  );
}

/** The chip's ×: one click takes the pull request back out, with no picker and no confirmation. */
function RemovePullRequestButton({ number, onRemove }: { number: number; onRemove: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-compact"
            data-testid="composer-branch-remove-pull-request"
            aria-label={`Remove pull request #${number}`}
            className="mr-1 size-5 shrink-0 rounded-full text-muted hover:bg-hover hover:text-ink"
            onClick={onRemove}
          >
            <X className="size-3" aria-hidden />
          </Button>
        }
      />
      <TooltipContent>Remove &middot; the thread starts from a new branch</TooltipContent>
    </Tooltip>
  );
}

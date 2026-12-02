import { useRef, type RefObject } from "react";
import { ChevronDown, GitBranch } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PALETTE_POPOVER_MOTION_CLASS } from "@/components/palette/motion/popover-motion";
import { PICKER_PANEL_CLASS } from "@/components/ui/picker";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { BranchTargetPicker } from "@/features/conversation/composer/execution/BranchTargetPicker";
import { StartFromOriginSwitch } from "@/features/conversation/composer/execution/StartFromOriginSwitch";
import { TARGET_TRIGGER_CLASS } from "@/features/conversation/composer/execution/target-trigger";
import type { BranchTarget } from "@/features/conversation/composer/execution/targets/branch-target";
import { cn } from "@/lib/utils";
import { MOVE_TRIGGER_CLASS } from "./move-step-context";
import type { MoveTargetState } from "./useMoveTarget";

interface BaseBranchTriggerProps {
  readonly workspaceId: string;
  readonly target: MoveTargetState;
  /** Where focus goes after a pick: the Move button, since the pick was the decision and Enter moves next. */
  readonly afterPick: RefObject<HTMLElement | null>;
  /** Called when the user changes the base or Start from origin, so a failure that belonged to the old base can go. */
  readonly onChange: () => void;
  /** Whether the picker is open. The step holds it, so Pick branch after a failure can open it at this trigger. */
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The base this trigger names is what failed, so the trigger reads in the error colour until it changes. */
  readonly failed: boolean;
}

/**
 * What a new worktree starts from, as the composer's base-branch trigger: `From main`, with the composer's branch
 * picker in a popover under it. A pick records the base and closes the popover; nothing moves until Move. Esc closes
 * the popover first and returns focus to this trigger.
 */
export function BaseBranchTrigger({ workspaceId, target, afterPick, onChange, open, onOpenChange, failed }: BaseBranchTriggerProps) {
  // Esc returns focus to the trigger the user left; a pick sends it on to Move.
  const picked = useRef(false);
  const pick = (next: BranchTarget) => {
    // The picker lists worktrees only for the composer's Existing worktree, which this palette does not offer.
    if (next.kind === "detached-worktree") return;
    onChange();
    target.select(next);
    picked.current = true;
    onOpenChange(false);
  };
  return (
    <Popover open={open} onOpenChange={(next) => { onOpenChange(next); if (next) picked.current = false; }}>
      <PopoverTrigger
        render={
          <Button type="button" variant="ghost" size="compact" data-testid="move-base-branch-trigger" className={cn(TARGET_TRIGGER_CLASS, MOVE_TRIGGER_CLASS, "min-w-0 shrink", failed && "text-error hover:text-error")}>
            <GitBranch className="size-3.5" aria-hidden />
            <span className="min-w-0 text-fade">{target.baseLabel}</span>
            <ChevronDown className="size-3" aria-hidden />
          </Button>
        }
      />
      {/* The trigger is pinned right and grows leftward, so end alignment keeps the popover still when the label changes. */}
      <PopoverContent align="end" side="bottom" sideOffset={4} className={cn(PICKER_PANEL_CLASS, "max-[560px]:w-[calc(100vw-4.8rem)]", PALETTE_POPOVER_MOTION_CLASS)} finalFocus={() => (picked.current ? afterPick.current : true)}>
        <BranchTargetPicker
          workspaceId={workspaceId}
          list="branches-and-pull-requests"
          tall
          value={target.source === "pr" && target.pullRequestNumber !== undefined ? { kind: "pull-request", number: target.pullRequestNumber } : target.branch.name ? { kind: "branch", name: target.branch.name } : null}
          footer={<StartFromOriginSwitch origin={{ checked: target.originOn, forced: target.originForced, set: (on) => { onChange(); target.setStartFromOrigin(on); } }} />}
          onSelect={pick}
        />
      </PopoverContent>
    </Popover>
  );
}

import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { GitBranch } from "lucide-react";
import type { Workspace } from "@mcode/contracts/models/workspace";
import { FadePresence } from "@/components/palette/motion/Reveal";
import { Button } from "@/components/ui/button";
import { ShortcutKeys } from "@/components/ui/shortcut-keys";
import { Spinner } from "@/components/ui/spinner";
import type { ComposerMode } from "@/features/conversation/composer/execution/composer-mode";
import { TARGET_TRIGGER_CLASS } from "@/features/conversation/composer/execution/target-trigger";
import { useDefaultBranchTarget } from "@/features/conversation/composer/execution/targets/useBranchTargets";
import { PALETTE_POPOVER_MOTION_CLASS } from "@/components/palette/motion/popover-motion";
import { WorkspaceTargetMenu } from "@/features/conversation/composer/execution/WorkspaceTargetMenu";
import { PROJECT_SLOT_CLASS } from "@/features/conversation/messages/chat-view/ProjectSlotHeading";
import { basename } from "@/lib/path";
import { cn } from "@/lib/utils";
import { BaseBranchTrigger } from "./BaseBranchTrigger";
import { MoveActionButton } from "./MoveActionButton";
import { MoveFooter, MoveMessage, MoveStepFrame } from "./MoveStepFrame";
import { FOLDER_CHECK_FAILED, FOLDER_CHECKING } from "./move-failure-copy";
import { isConfirmShortcut, moveReady, type MoveStepContext } from "./move-step-context";

/** Local first would hide the worktree the user is more likely to want; the composer's menu lists New worktree first too. */
const MODES: readonly ComposerMode[] = ["worktree", "direct"];

/**
 * Where the thread runs in the chosen project, and the Move that sends it. The controls are the composer's own: its
 * Workspace menu, and for a new worktree its base-branch trigger with the branch picker. Choosing moves nothing; only
 * Move does, so Enter on a project can never move a thread by itself.
 */
export function ConfirmStep({ ctx, project }: { readonly ctx: MoveStepContext; readonly project: Workspace }) {
  const { preflight, target, run } = ctx;
  const moveRef = useRef<HTMLButtonElement>(null);
  const [branchOpen, setBranchOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const pickBranch = run.kind === "failed" && run.pickBranch;
  const request = target.request();
  const canMove = moveReady(ctx) && request !== null;
  const checking = preflight.read.status === "pending";
  // Focus lands on Move when the step appears, so a second Enter is the whole confirmation. A running move takes the
  // button away, so it lands again when the run ends and Try again stands in its place.
  useEffect(() => moveRef.current?.focus(), [run.kind]);
  const move = () => {
    if (canMove) ctx.moveInto(project, request);
  };
  const shortcut = (event: KeyboardEvent) => {
    if (!isConfirmShortcut(event)) return;
    event.preventDefault();
    move();
  };
  const checkFailed = preflight.read.status === "failed"
    ? <MoveMessage tone="error" action={{ label: "Retry", onClick: preflight.retry }}>{FOLDER_CHECK_FAILED}</MoveMessage>
    : null;
  return (
    <MoveStepFrame
      threadTitle={ctx.threadTitle}
      trail={{ label: "Projects", onBack: ctx.back }}
      run={run}
      message={checkFailed}
      noticeBelow
      footer={
        <MoveFooter left={checking ? <CheckingFolder /> : null}>
          {pickBranch ? <FadePresence><Button type="button" variant="ghost" className="h-8 px-2 text-muted hover:text-ink max-[560px]:h-10" onClick={() => setBranchOpen(true)}>Pick branch</Button></FadePresence> : null}
          <MoveActionButton buttonRef={moveRef} covered={branchOpen || menuOpen} label={run.kind === "failed" ? "Try again" : "Move"} shortcut={<ShortcutKeys keys={["Enter"]} />} enabled={canMove} onClick={move} />
        </MoveFooter>
      }
    >
      <div className="px-2.5 pt-1 pb-4" onKeyDown={shortcut}>
        <ProjectHeading project={project} onBack={ctx.back} />
        <ControlRow ctx={ctx} project={project} dimmed={checking} moveRef={moveRef} branch={{ open: branchOpen, setOpen: setBranchOpen, failed: pickBranch }} onMenuOpenChange={setMenuOpen} />
      </div>
    </MoveStepFrame>
  );
}

/** `Move to <project>`: the name is the composer's project slot, and it is the way back to the project list. */
function ProjectHeading({ project, onBack }: { readonly project: Workspace; readonly onBack: () => void }) {
  return (
    <h2 data-palette-heading aria-label={`Move to ${project.name}`} className="mt-2 mb-2.5 flex h-6 min-w-0 items-baseline text-lg font-semibold text-ink">
      <span data-heading-word className="shrink-0">Move to&nbsp;</span>
      <button type="button" data-glide-target aria-label={`${project.name}, back to the project list`} className={PROJECT_SLOT_CLASS} onClick={onBack}>
        {/* The fade masks only the name; masking the button would clip its focus outline. */}
        <span className="text-fade">{project.name}</span>
      </button>
    </h2>
  );
}

function CheckingFolder() {
  return (
    <p role="status" className="flex items-center gap-2">
      <Spinner size={16} />
      {FOLDER_CHECKING}
    </p>
  );
}

interface ControlRowProps {
  readonly ctx: MoveStepContext;
  readonly project: Workspace;
  /** The folder check is running: the workspace trigger is dimmed and the base side is empty. */
  readonly dimmed: boolean;
  readonly moveRef: RefObject<HTMLButtonElement | null>;
  readonly branch: BranchPickerState;
  /** Called when the workspace menu opens or closes. */
  readonly onMenuOpenChange: (open: boolean) => void;
}

/** The base-branch picker's open state, held by the step so Pick branch can open it, and whether its base is what failed. */
interface BranchPickerState {
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
  readonly failed: boolean;
}

/**
 * The one row of controls under the heading, with no fill behind it. The workspace menu sits at the left. At the right,
 * Local shows the branch the project is on as plain text, since moving a thread must not switch the shared folder's
 * branch; a new worktree shows the base-branch trigger.
 */
function ControlRow({ ctx, project, dimmed, moveRef, branch, onMenuOpenChange }: ControlRowProps) {
  const { target } = ctx;
  // After a menu pick the user's next key is Enter on Move; after Esc they stay on the trigger they left.
  const picked = useRef(false);
  return (
    <div className={cn("-mx-2 flex items-center justify-between gap-2", dimmed && "opacity-50")}>
      <WorkspaceTargetMenu
        mode={target.mode}
        isGitRepo={project.is_git_repo}
        folder={basename(project.path)}
        modes={MODES}
        side="bottom"
        disabled={dimmed}
        contentClassName={PALETTE_POPOVER_MOTION_CLASS}
        onOpenChange={onMenuOpenChange}
        finalFocus={() => {
          const afterPick = picked.current;
          picked.current = false;
          return afterPick ? moveRef.current : true;
        }}
        onModeChange={(mode) => {
          if (mode === "existing-worktree") return;
          picked.current = true;
          ctx.clearFailure();
          target.setMode(mode);
        }}
      />
      {dimmed ? null : <BaseSide ctx={ctx} project={project} moveRef={moveRef} picker={branch} />}
    </div>
  );
}

function BaseSide({ ctx, project, moveRef, picker }: { readonly ctx: MoveStepContext; readonly project: Workspace; readonly moveRef: RefObject<HTMLButtonElement | null>; readonly picker: BranchPickerState }) {
  const branch = useDefaultBranchTarget(project.is_git_repo ? { workspaceId: project.id } : null);
  if (!project.is_git_repo) return <span className={cn(TARGET_TRIGGER_CLASS, "inline-flex items-center")}>Not a git repo</span>;
  if (ctx.target.mode === "worktree") {
    return <BaseBranchTrigger workspaceId={project.id} target={ctx.target} afterPick={moveRef} onChange={ctx.clearFailure} open={picker.open} onOpenChange={picker.setOpen} failed={picker.failed} />;
  }
  if (!branch) return null;
  return (
    <span className={cn(TARGET_TRIGGER_CLASS, "inline-flex min-w-0 items-center")}>
      <GitBranch className="size-3.5" aria-hidden />
      <span className="min-w-0 text-fade">{`On ${branch.name}`}</span>
    </span>
  );
}


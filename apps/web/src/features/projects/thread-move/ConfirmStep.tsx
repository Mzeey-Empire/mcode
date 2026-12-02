import { useEffect, useRef, type KeyboardEvent, type RefObject } from "react";
import { GitBranch } from "lucide-react";
import type { Workspace } from "@mcode/contracts/models/workspace";
import { Button } from "@/components/ui/button";
import { ShortcutKeys } from "@/components/ui/shortcut-keys";
import { Spinner } from "@/components/ui/spinner";
import type { ComposerMode } from "@/features/conversation/composer/execution/composer-mode";
import { TARGET_TRIGGER_CLASS } from "@/features/conversation/composer/execution/target-trigger";
import { useDefaultBranchTarget } from "@/features/conversation/composer/execution/targets/useBranchTargets";
import { WorkspaceTargetMenu } from "@/features/conversation/composer/execution/WorkspaceTargetMenu";
import { PROJECT_SLOT_CLASS } from "@/features/conversation/messages/chat-view/ProjectSlotHeading";
import { basename } from "@/lib/path";
import { cn } from "@/lib/utils";
import { BaseBranchTrigger } from "./BaseBranchTrigger";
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
  const request = target.request();
  const canMove = moveReady(ctx) && request !== null;
  const checking = preflight.read.status === "pending";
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
          <MoveButton buttonRef={moveRef} label={run.kind === "failed" ? "Try again" : "Move"} enabled={canMove} onMove={move} />
        </MoveFooter>
      }
    >
      <div className="px-2.5 pt-1 pb-4" onKeyDown={shortcut}>
        <ProjectHeading project={project} onBack={ctx.back} />
        <ControlRow ctx={ctx} project={project} dimmed={checking} moveRef={moveRef} />
      </div>
    </MoveStepFrame>
  );
}

/** `Move to <project>`: the name is the composer's project slot, and it is the way back to the project list. */
function ProjectHeading({ project, onBack }: { readonly project: Workspace; readonly onBack: () => void }) {
  return (
    <h2 aria-label={`Move to ${project.name}`} className="mt-2 mb-2.5 flex h-6 min-w-0 items-baseline text-lg font-semibold text-ink">
      <span className="shrink-0">Move to&nbsp;</span>
      <button type="button" aria-label={`${project.name}, back to the project list`} className={PROJECT_SLOT_CLASS} onClick={onBack}>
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
}

/**
 * The one row of controls under the heading, with no fill behind it. The workspace menu sits at the left. At the right,
 * Local shows the branch the project is on as plain text, since moving a thread must not switch the shared folder's
 * branch; a new worktree shows the base-branch trigger.
 */
function ControlRow({ ctx, project, dimmed, moveRef }: ControlRowProps) {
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
      {dimmed ? null : <BaseSide ctx={ctx} project={project} moveRef={moveRef} />}
    </div>
  );
}

function BaseSide({ ctx, project, moveRef }: { readonly ctx: MoveStepContext; readonly project: Workspace; readonly moveRef: RefObject<HTMLButtonElement | null> }) {
  const branch = useDefaultBranchTarget(project.is_git_repo ? { workspaceId: project.id } : null);
  if (!project.is_git_repo) return <span className={cn(TARGET_TRIGGER_CLASS, "inline-flex items-center")}>Not a git repo</span>;
  if (ctx.target.mode === "worktree") {
    return <BaseBranchTrigger workspaceId={project.id} target={ctx.target} afterPick={moveRef} onChange={ctx.clearFailure} />;
  }
  if (!branch) return null;
  return (
    <span className={cn(TARGET_TRIGGER_CLASS, "inline-flex min-w-0 items-center")}>
      <GitBranch className="size-3.5" aria-hidden />
      <span className="min-w-0 text-fade">{`On ${branch.name}`}</span>
    </span>
  );
}

interface MoveButtonProps {
  readonly buttonRef: RefObject<HTMLButtonElement | null>;
  readonly label: string;
  readonly enabled: boolean;
  readonly onMove: () => void;
}

/**
 * The footer's one action. It takes focus when it appears, so a second Enter is the whole confirmation, and again after
 * a failure replaces it with Try again. While the folder check holds it, it stays focusable and says so with
 * `aria-disabled`: a button that vanished would lose the focus, and one that lost its label would jump.
 */
function MoveButton({ buttonRef, label, enabled, onMove }: MoveButtonProps) {
  useEffect(() => buttonRef.current?.focus(), [buttonRef]);
  return (
    <Button
      ref={buttonRef}
      type="button"
      variant="secondary"
      disabled={!enabled}
      focusableWhenDisabled
      aria-keyshortcuts="Enter"
      className="data-disabled:opacity-50 data-disabled:hover:bg-button-secondary data-disabled:active:inset-ring-0"
      // Held Enter would repeat on this button as soon as Enter on a project put focus here, and move the thread in one press.
      onKeyDown={(event) => {
        if (event.key === "Enter" && event.repeat) event.preventDefault();
      }}
      onClick={onMove}
    >
      {label}
      <span aria-hidden className="inline-flex max-[560px]:hidden">
        <ShortcutKeys keys={["Enter"]} />
      </span>
    </Button>
  );
}

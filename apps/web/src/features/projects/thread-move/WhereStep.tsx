import { FolderInput } from "lucide-react";
import type { Workspace } from "@mcode/contracts/models/workspace";
import { WorktreeModeIcon } from "@/components/icons/WorktreeModeIcon";
import { CommandList } from "@/components/ui/command";
import { useDefaultBranchTarget } from "@/features/conversation/composer/execution/targets/useBranchTargets";
import { ProjectIcon } from "../icons/ProjectIcon";
import { existingFolderMessage } from "./existing-folder-message";
import { Crumbs, MoveRow } from "./MoveRow";
import { MoveStepFrame } from "./MoveStepFrame";
import { backOnEmptyBackspace, actionLabel, moveHints, moveReady, stepInput, useHighlightWhenReady, type MoveStepContext } from "./move-step-context";
import { LOCAL_TARGET } from "./useMoveTarget";

const MOVE_ROW = "move";
const WORKTREE_ROW = "worktree";

/** The project crumb every step inside a project starts with. */
export function projectCrumb(project: Workspace) {
  return { key: "project", lead: <ProjectIcon workspaceId={project.id} name={project.name} size={16} />, label: project.name };
}

/**
 * What the thread does in the project. Moving is one row, because it needs nothing else: the thread joins the
 * project's own checkout. A worktree is the second row, for a repository only.
 */
export function WhereStep({ ctx, project }: { readonly ctx: MoveStepContext; readonly project: Workspace }) {
  const branch = useDefaultBranchTarget(project.is_git_repo ? { workspaceId: project.id } : null);
  const openWorktrees = () => ctx.open({ kind: "worktrees", projectId: project.id });
  useHighlightWhenReady(ctx, MOVE_ROW);
  const input = stepInput(ctx, {
    placeholder: "Where should it run",
    inputLabel: "Where should the thread run",
    modeLabel: "where",
    query: "",
    setQuery: () => {},
    readOnly: true,
    crumbs: <Crumbs trail={[projectCrumb(project)]} />,
    onKeyDown: (event) => {
      if (backOnEmptyBackspace(ctx, event)) return;
      if (event.key === "ArrowRight" && ctx.highlight === WORKTREE_ROW) {
        event.preventDefault();
        openWorktrees();
      }
    },
  });
  const enter = ctx.highlight === WORKTREE_ROW ? "Choose" : actionLabel(ctx, MOVE_ROW, "Move");
  return (
    <MoveStepFrame job={ctx.job} threadTitle={ctx.threadTitle} input={input} run={ctx.run} message={existingFolderMessage(ctx)} hints={moveHints(ctx, { enter, right: ctx.highlight === WORKTREE_ROW ? "Worktrees" : undefined })}>
      <CommandList className="max-h-80">
        <MoveRow
          id={MOVE_ROW}
          lead={<FolderInput aria-hidden className="size-[1.4rem]" />}
          label={`Move to ${project.name}`}
          meta={project.is_git_repo && branch ? `Local, on ${branch.name}` : null}
          disabled={!moveReady(ctx)}
          onSelect={() => ctx.moveInto(project, MOVE_ROW, LOCAL_TARGET)}
        />
        {project.is_git_repo ? (
          <MoveRow
            id={WORKTREE_ROW}
            lead={<WorktreeModeIcon size={14} />}
            label="Run in a worktree"
            chevron="always"
            onSelect={openWorktrees}
          />
        ) : null}
      </CommandList>
    </MoveStepFrame>
  );
}

import { Check } from "lucide-react";
import type { Workspace } from "@mcode/contracts/models/workspace";
import { WorktreeModeIcon } from "@/components/icons/WorktreeModeIcon";
import { CommandList } from "@/components/ui/command";
import type { BranchRefTarget, BranchTarget } from "@/features/conversation/composer/execution/targets/branch-target";
import { useBranchTargets, useDebouncedQuery } from "@/features/conversation/composer/execution/targets/useBranchTargets";
import { Crumbs, EmptyNote, MoveRow } from "./MoveRow";
import { MoveMessage, MoveStepFrame } from "./MoveStepFrame";
import { actionLabel, backOnEmptyBackspace, moveHints, stepInput, type MoveStepContext } from "./move-step-context";
import { projectCrumb } from "./WhereStep";

const MORE_ROW = "more-branches";

function isBranch(target: BranchTarget): target is BranchRefTarget {
  return target.kind === "branch";
}

/**
 * The branches a new worktree can start from. Picking one is the move, so there is nothing to confirm after it.
 * The server filters the list and sends it in pages, so the last row says how much of it is on screen.
 */
export function BranchStep({ ctx, project }: { readonly ctx: MoveStepContext; readonly project: Workspace }) {
  const filter = useDebouncedQuery(ctx.query);
  const list = useBranchTargets({ workspaceId: project.id, purpose: "new-thread", query: filter });
  const branches = list.items.filter(isBranch);
  const hiddenCount = list.total === null ? 0 : Math.max(0, list.total - list.items.length);
  const pick = (branch: BranchRefTarget, row: string) => {
    ctx.target.selectBranch(branch);
    ctx.moveInto(project, row, ctx.target.newWorktree(branch));
  };
  const input = stepInput(ctx, {
    placeholder: "Search branches",
    inputLabel: "Search branches",
    modeLabel: "branch",
    query: ctx.query,
    setQuery: ctx.setQuery,
    mono: true,
    crumbs: <Crumbs trail={[projectCrumb(project), { key: "worktree", lead: <WorktreeModeIcon size={14} />, label: "Worktree" }]} />,
    onKeyDown: (event) => { backOnEmptyBackspace(ctx, event); },
  });
  const message = list.status.kind === "failed"
    ? <MoveMessage tone="error" action={{ label: "Retry", onClick: list.retry }}>Couldn't list this project's branches.</MoveMessage>
    : null;
  const enter = ctx.highlight === MORE_ROW ? "Show more" : actionLabel(ctx, ctx.highlight, "Move");
  return (
    <MoveStepFrame job={ctx.job} threadTitle={ctx.threadTitle} input={input} run={ctx.run} message={message} hints={moveHints(ctx, { enter })}>
      <CommandList className="max-h-80">
        {branches.map((branch) => {
          const id = `branch:${branch.name}`;
          return (
            <MoveRow
              key={branch.name}
              id={id}
              lead={branch.name === ctx.target.branch.name ? <Check aria-label="Starts from this branch" className="size-[1.4rem]" /> : null}
              label={branch.name}
              mono
              onSelect={() => pick(branch, id)}
            />
          );
        })}
        {branches.length === 0 && list.status.kind === "ready" ? <EmptyNote>{filter === "" ? "No branches." : `No branches match "${filter}".`}</EmptyNote> : null}
        {hiddenCount > 0 ? (
          <MoveRow id={MORE_ROW} lead={null} label="Show more" meta={`Showing ${list.items.length} of ${list.total}`} onSelect={list.loadMore} />
        ) : null}
      </CommandList>
    </MoveStepFrame>
  );
}

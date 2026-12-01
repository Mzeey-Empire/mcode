import { useEffect } from "react";
import { GitBranch } from "lucide-react";
import type { Workspace } from "@mcode/contracts/models/workspace";
import { WorktreeModeIcon } from "@/components/icons/WorktreeModeIcon";
import { CommandGroup, CommandList } from "@/components/ui/command";
import type { BranchTarget, BranchTargetWorktree } from "@/features/conversation/composer/execution/targets/branch-target";
import { revalidateBranchTargets, useBranchTargets, useDebouncedQuery } from "@/features/conversation/composer/execution/targets/useBranchTargets";
import { existingFolderMessage } from "./existing-folder-message";
import { Crumbs, EmptyNote, MoveRow } from "./MoveRow";
import { MoveMessage, MoveStepFrame } from "./MoveStepFrame";
import { actionLabel, backOnEmptyBackspace, moveHints, moveReady, stepInput, useHighlightWhenReady, type MoveStepContext } from "./move-step-context";
import { rowsAnswerQuery } from "./search-rows";
import { projectCrumb } from "./WhereStep";

const NEW_WORKTREE_ROW = "new-worktree";
const MORE_WORKTREES_ROW = "more-worktrees";

interface ExistingWorktree {
  readonly choice: Extract<BranchTarget, { kind: "branch" | "detached-worktree" }>;
  readonly worktree: BranchTargetWorktree;
}

/** The checkouts the project already has: a branch another checkout holds, or a detached checkout. */
function existingWorktrees(items: readonly BranchTarget[]): readonly ExistingWorktree[] {
  return items.flatMap((item): ExistingWorktree[] => {
    if (item.kind === "detached-worktree") return [{ choice: item, worktree: item.worktree }];
    return item.kind === "branch" && item.worktree ? [{ choice: item, worktree: item.worktree }] : [];
  });
}

/** What the checkout is on, in one line beside its folder: the branch, or the short commit of a detached one. Nothing when the folder already says it. */
function worktreeDetail({ choice, worktree }: ExistingWorktree): string | undefined {
  const detail = choice.kind === "branch" ? choice.branchName : choice.headShortSha;
  return detail === worktree.folder ? undefined : detail;
}

/** The branch a new worktree starts from, as a button so a click reaches the branch list the right arrow opens. */
function FromBranch({ branch, onOpen }: { readonly branch: string; readonly onOpen: () => void }) {
  return (
    <span className="flex min-w-0 items-center gap-1">
      from{" "}
      <button
        type="button"
        className="text-fade rounded-sm px-1 font-mono text-ink hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus"
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          event.stopPropagation();
          onOpen();
        }}
      >
        {branch === "" ? "Choose a branch" : branch}
      </button>
    </span>
  );
}

/** What Enter does on the row the keyboard is on. A new worktree opens the branch list until its base branch is known. */
function enterLabel(ctx: MoveStepContext, { needsBase, baseUnknown }: { readonly needsBase: boolean; readonly baseUnknown: boolean }): string | null {
  if (needsBase) return "Choose base";
  if (ctx.highlight === MORE_WORKTREES_ROW) return "Show more";
  if (ctx.highlight === NEW_WORKTREE_ROW && baseUnknown) return "Choose";
  return actionLabel(ctx, ctx.highlight, "Move");
}

/**
 * Where in the project's repository the thread works: a new worktree from a branch, or one the project already has.
 * A new worktree is the first row and moves on its own when the base branch is known.
 */
export function WorktreesStep({ ctx, project }: { readonly ctx: MoveStepContext; readonly project: Workspace }) {
  const filter = useDebouncedQuery(ctx.query);
  const list = useBranchTargets({ workspaceId: project.id, purpose: "existing-worktree", query: filter });
  // The list is cached across opens, and a worktree made outside Mcode pushes no event, so it is read again on entry.
  useEffect(() => {
    revalidateBranchTargets({ workspaceId: project.id, threadId: undefined, purpose: "existing-worktree" });
  }, [project.id]);
  const existing = existingWorktrees(list.items);
  const answersQuery = rowsAnswerQuery(ctx.query, filter, list);
  const moreWorktrees = list.total !== null && list.total > list.items.length;
  const openBranches = () => ctx.open({ kind: "branch", projectId: project.id });
  const startNewWorktree = () => {
    const target = ctx.target.newWorktree();
    if (target) ctx.moveInto(project, NEW_WORKTREE_ROW, target);
    else openBranches();
  };
  const input = stepInput(ctx, {
    placeholder: "Search worktrees",
    inputLabel: "Search worktrees",
    modeLabel: "worktrees",
    query: ctx.query,
    setQuery: ctx.setQuery,
    crumbs: <Crumbs trail={[projectCrumb(project), { key: "worktree", lead: <WorktreeModeIcon size={14} />, label: "Worktrees" }]} />,
    onKeyDown: (event) => {
      if (backOnEmptyBackspace(ctx, event)) return;
      if (event.key === "ArrowRight" && ctx.highlight === NEW_WORKTREE_ROW && event.currentTarget.selectionStart === ctx.query.length) {
        event.preventDefault();
        openBranches();
      }
    },
  });
  const listFailed = list.status.kind === "failed"
    ? <MoveMessage tone="error" action={{ label: "Retry", onClick: list.retry }}>Couldn't list this project's worktrees.</MoveMessage>
    : null;
  const message = existingFolderMessage(ctx, listFailed);
  const needsBase = existing.some(({ choice, worktree }) => choice.kind === "detached-worktree" && ctx.highlight === `worktree:${worktree.path}`);
  const baseUnknown = ctx.target.newWorktree() === null;
  const enter = enterLabel(ctx, { needsBase, baseUnknown });
  const ready = moveReady(ctx);
  useHighlightWhenReady(ctx, NEW_WORKTREE_ROW);
  return (
    <MoveStepFrame job={ctx.job} threadTitle={ctx.threadTitle} input={input} run={ctx.run} message={message} hints={moveHints(ctx, { enter, right: ctx.highlight === NEW_WORKTREE_ROW ? "Branch" : undefined })}>
      <CommandList className="max-h-80">
        <MoveRow
          id={NEW_WORKTREE_ROW}
          lead={<GitBranch aria-hidden className="size-[1.4rem]" />}
          label="New worktree"
          meta={<FromBranch branch={ctx.target.baseLabel} onOpen={openBranches} />}
          // Without a base branch the row opens the branch list, which needs no folder check.
          disabled={!ready && !baseUnknown}
          onSelect={startNewWorktree}
        />
        {existing.length > 0 ? (
          <CommandGroup heading="Existing worktrees" className="mt-1 p-0">
            {existing.map((entry) => {
              const { choice, worktree } = entry;
              const id = `worktree:${worktree.path}`;
              return (
                <MoveRow
                  key={worktree.path}
                  id={id}
                  lead={<WorktreeModeIcon size={14} />}
                  label={worktree.folder}
                  mono
                  meta={worktreeDetail(entry)}
                  // A detached checkout only opens the branch step, where its base is picked.
                  disabled={!ready && choice.kind !== "detached-worktree"}
                  // A detached checkout has no branch of its own, so its move waits for a base picked in the branch step.
                  onSelect={() => {
                    // Rows kept from the previous search must not act on a search the user has already changed.
                    if (!answersQuery) return;
                    if (choice.kind === "detached-worktree") ctx.open({ kind: "branch", projectId: project.id, baseFor: worktree.path });
                    else ctx.moveInto(project, id, ctx.target.existingWorktree(worktree.path));
                  }}
                />
              );
            })}
          </CommandGroup>
        ) : null}
        {moreWorktrees ? (
          <MoveRow id={MORE_WORKTREES_ROW} lead={null} label="Show more" meta={`Showing ${list.items.length} of ${list.total}`} onSelect={list.loadMore} />
        ) : null}
        {filter !== "" && existing.length === 0 && list.status.kind === "ready" ? <EmptyNote>{`No worktrees match "${filter}".`}</EmptyNote> : null}
      </CommandList>
    </MoveStepFrame>
  );
}

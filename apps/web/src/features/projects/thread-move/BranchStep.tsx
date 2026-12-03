import { useEffect } from "react";
import { Check, CloudDownload, GitPullRequest } from "lucide-react";
import type { Workspace } from "@mcode/contracts/models/workspace";
import { WorktreeModeIcon } from "@/components/icons/WorktreeModeIcon";
import { CommandGroup, CommandList } from "@/components/ui/command";
import type { BranchRefTarget, BranchTarget, PullRequestBranchTarget } from "@/features/conversation/composer/execution/targets/branch-target";
import { revalidateBranchTargets, useBranchTargets, useDebouncedQuery } from "@/features/conversation/composer/execution/targets/useBranchTargets";
import { revalidatePullRequestTargets, usePullRequestTargets } from "@/features/conversation/composer/execution/targets/usePullRequestTargets";
import { existingFolderMessage } from "./existing-folder-message";
import { Crumbs, EmptyNote, MoveRow } from "./MoveRow";
import { MoveMessage, MoveStepFrame } from "./MoveStepFrame";
import { actionLabel, backOnEmptyBackspace, moveHints, moveReady, stepInput, useHighlightWhenReady, type MoveStepContext } from "./move-step-context";
import { rowsAnswerQuery } from "./search-rows";
import { projectCrumb } from "./WhereStep";

const MORE_BRANCHES_ROW = "more-branches";
const MORE_PULL_REQUESTS_ROW = "more-pull-requests";
const ORIGIN_ROW = "start-from-origin";

const branchRowId = (branch: BranchRefTarget) => `branch:${branch.name}`;
const pullRequestRowId = (pullRequest: PullRequestBranchTarget) => `pr:${pullRequest.number}`;

function isBranch(target: BranchTarget): target is BranchRefTarget {
  return target.kind === "branch";
}

interface BranchStepProps {
  readonly ctx: MoveStepContext;
  readonly project: Workspace;
  /** The detached worktree this step picks a base branch for. Absent when the step picks what a new worktree starts from. */
  readonly baseFor: string | undefined;
}

/**
 * The branches, and for a new worktree the pull requests after them. The composer lists both in one search; so does
 * this. Pull requests follow once every branch is listed, so rows never jump in above the one the user is on, and a
 * failed pull request search drops the group instead of stopping the branch list.
 */
function useWorktreeSources(projectId: string, filter: string, withPullRequests: boolean) {
  const branches = useBranchTargets({ workspaceId: projectId, purpose: "new-thread", query: filter });
  const pullRequests = usePullRequestTargets(withPullRequests ? { workspaceId: projectId, query: filter } : null);
  // The lists are cached across opens, and the composer refetches when it opens, so a branch made a minute ago shows.
  useEffect(() => {
    revalidateBranchTargets({ workspaceId: projectId, threadId: undefined, purpose: "new-thread" });
    if (withPullRequests) revalidatePullRequestTargets(projectId);
  }, [projectId, withPullRequests]);
  const exhausted = branches.total !== null && branches.items.length >= branches.total;
  const listed = exhausted && pullRequests.status.kind !== "failed";
  return {
    branches,
    pullRequests,
    branchRows: branches.items.filter(isBranch),
    pullRequestRows: listed ? pullRequests.items : [],
    moreBranches: branches.total !== null && branches.total > branches.items.length,
    morePullRequests: listed && pullRequests.total !== null && pullRequests.total > pullRequests.items.length,
  };
}

/**
 * What a worktree starts from. For a new worktree the branches and the pull requests are one searchable list, as in
 * the composer's picker, and the pinned row under it turns Start from origin on or off. For a detached worktree only
 * branches are listed, and the pick is its base. Either way the pick is the move, so nothing follows it to confirm.
 */
export function BranchStep({ ctx, project, baseFor }: BranchStepProps) {
  const filter = useDebouncedQuery(ctx.query);
  const sources = useWorktreeSources(project.id, filter, baseFor === undefined);
  const newWorktree = baseFor === undefined;
  const input = stepInput(ctx, {
    placeholder: newWorktree ? "Search branches and pull requests" : "Search branches",
    inputLabel: newWorktree ? "Search branches and pull requests" : "Search base branches",
    modeLabel: "branch",
    query: ctx.query,
    setQuery: ctx.setQuery,
    mono: true,
    crumbs: <Crumbs trail={[projectCrumb(project), { key: "worktree", lead: <WorktreeModeIcon size={14} />, label: newWorktree ? "New worktree" : "Base branch" }]} />,
    onKeyDown: (event) => { backOnEmptyBackspace(ctx, event); },
  });
  const listFailed = sources.branches.status.kind === "failed"
    ? <MoveMessage tone="error" action={{ label: "Retry", onClick: sources.branches.retry }}>Couldn't list this project's branches.</MoveMessage>
    : null;
  const message = existingFolderMessage(ctx, listFailed);
  const firstBranch = sources.branchRows[0];
  const firstPullRequest = sources.pullRequestRows[0];
  useHighlightWhenReady(ctx, firstBranch ? branchRowId(firstBranch) : firstPullRequest ? pullRequestRowId(firstPullRequest) : null);
  return (
    <MoveStepFrame job={ctx.job} threadTitle={ctx.threadTitle} input={input} run={ctx.run} message={message} hints={moveHints(ctx, { enter: enterLabel(ctx) })}>
      <CommandList className="max-h-80">
        <SourceRows ctx={ctx} project={project} baseFor={baseFor} filter={filter} sources={sources} />
        {newWorktree ? <StartFromOrigin ctx={ctx} /> : null}
      </CommandList>
    </MoveStepFrame>
  );
}

interface SourceRowsProps {
  readonly ctx: MoveStepContext;
  readonly project: Workspace;
  readonly baseFor: string | undefined;
  readonly filter: string;
  readonly sources: ReturnType<typeof useWorktreeSources>;
}

function SourceRows({ ctx, project, baseFor, filter, sources }: SourceRowsProps) {
  const { branches, pullRequests, branchRows, pullRequestRows } = sources;
  const { pickBranch, pickPullRequest } = useBranchPicks(ctx, project, baseFor);
  // A pick on rows kept from the previous search would move the thread somewhere the input no longer names.
  const branchesAnswer = rowsAnswerQuery(ctx.query, filter, branches);
  const pullRequestsAnswer = rowsAnswerQuery(ctx.query, filter, pullRequests);
  const nothingListed = branchRows.length === 0 && pullRequestRows.length === 0 && branches.status.kind === "ready";
  return (
    <>
      {branchRows.map((branch) => (
        <BranchRow key={branch.name} branch={branch} disabled={!moveReady(ctx)} isBase={baseFor === undefined && isPickedBranch(ctx, branch)} onPick={branchesAnswer ? pickBranch : ignorePick} />
      ))}
      {sources.moreBranches ? (
        <MoveRow id={MORE_BRANCHES_ROW} lead={null} label="Show more" meta={`Showing ${branches.items.length} of ${branches.total}`} onSelect={branches.loadMore} />
      ) : null}
      {pullRequestRows.length > 0 ? (
        <CommandGroup heading="Pull requests" className="mt-1 p-0">
          {pullRequestRows.map((pullRequest) => (
            <PullRequestRow key={pullRequest.number} pullRequest={pullRequest} ctx={ctx} disabled={!moveReady(ctx)} onPick={pullRequestsAnswer ? pickPullRequest : ignorePick} />
          ))}
        </CommandGroup>
      ) : null}
      {sources.morePullRequests ? (
        <MoveRow id={MORE_PULL_REQUESTS_ROW} lead={null} label="Show more pull requests" meta={`Showing ${pullRequests.items.length} of ${pullRequests.total}`} onSelect={pullRequests.loadMore} />
      ) : null}
      {nothingListed ? <EmptyNote>{filter === "" ? "No branches." : `No branches or pull requests match "${filter}".`}</EmptyNote> : null}
    </>
  );
}

/** A pick is the move. A new worktree records it first, so a retry and the New worktree row start from the same place. */
function useBranchPicks(ctx: MoveStepContext, project: Workspace, baseFor: string | undefined) {
  const pickBranch = (branch: BranchRefTarget, row: string) => {
    if (baseFor !== undefined) {
      ctx.moveInto(project, row, ctx.target.detachedWorktree(baseFor, branch));
      return;
    }
    ctx.target.select(branch);
    ctx.moveInto(project, row, ctx.target.newWorktree(branch));
  };
  const pickPullRequest = (pullRequest: PullRequestBranchTarget, row: string) => {
    ctx.target.select(pullRequest);
    ctx.moveInto(project, row, ctx.target.newWorktree(pullRequest));
  };
  return { pickBranch, pickPullRequest };
}

function ignorePick(): void {}

function isPickedBranch(ctx: MoveStepContext, branch: BranchRefTarget): boolean {
  return ctx.target.source === "branch" && branch.name === ctx.target.branch.name;
}

interface BranchRowProps {
  readonly branch: BranchRefTarget;
  readonly isBase: boolean;
  /** A pick is the move, so the row waits for the folder check. */
  readonly disabled: boolean;
  readonly onPick: (branch: BranchRefTarget, row: string) => void;
}

function BranchRow({ branch, isBase, disabled, onPick }: BranchRowProps) {
  const id = branchRowId(branch);
  return <MoveRow id={id} lead={isBase ? <Check aria-label="Starts from this branch" className="size-[1.4rem]" /> : null} label={branch.name} mono disabled={disabled} onSelect={() => onPick(branch, id)} />;
}

interface PullRequestRowProps {
  readonly pullRequest: PullRequestBranchTarget;
  readonly ctx: MoveStepContext;
  readonly disabled: boolean;
  readonly onPick: (pullRequest: PullRequestBranchTarget, row: string) => void;
}

function PullRequestRow({ pullRequest, ctx, disabled, onPick }: PullRequestRowProps) {
  const id = pullRequestRowId(pullRequest);
  const isBase = ctx.target.source === "pr" && ctx.target.pullRequestNumber === pullRequest.number;
  return (
    <MoveRow
      id={id}
      lead={isBase ? <Check aria-label="Starts from this pull request" className="size-[1.4rem]" /> : <GitPullRequest aria-hidden className="size-[1.4rem]" />}
      label={pullRequest.title}
      meta={<span className="font-mono">{`#${pullRequest.number} · ${pullRequest.headRefName}`}</span>}
      disabled={disabled}
      onSelect={() => onPick(pullRequest, id)}
    />
  );
}

function enterLabel(ctx: MoveStepContext): string | null {
  if (ctx.highlight === ORIGIN_ROW) return ctx.target.originOn ? "Turn off" : "Turn on";
  if (ctx.highlight === MORE_BRANCHES_ROW || ctx.highlight === MORE_PULL_REQUESTS_ROW) return "Show more";
  return actionLabel(ctx, ctx.highlight, "Move");
}

/**
 * Whether the new worktree starts from the fetched remote copy of the branch. It lives here, one step from the New
 * worktree row, so the steps before it stay as short as they are; the row reads `(remote)` once it is on.
 */
function StartFromOrigin({ ctx }: { readonly ctx: MoveStepContext }) {
  const { originOn, originForced } = ctx.target;
  return (
    <CommandGroup className="sticky bottom-0 mt-1 border-t border-border bg-panel p-0 pt-1">
      <MoveRow
        id={ORIGIN_ROW}
        lead={<CloudDownload aria-hidden className="size-[1.4rem]" />}
        label="Start from origin"
        meta={originForced ? "On, this branch is remote only" : originOn ? "On" : "Off"}
        disabled={originForced}
        onSelect={() => ctx.target.setStartFromOrigin(!originOn)}
      />
    </CommandGroup>
  );
}

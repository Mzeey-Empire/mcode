import type {
  PullRequestDetail,
  PullRequestIdentity,
  PullRequestMutationExpected,
  PullRequestReviewer,
  PullRequestReviewerTarget,
} from "@mcode/contracts/pull-requests";
import { Check, CircleMinus, CircleX, Clock, MessageCircle, UserPlus, Users, type LucideIcon } from "lucide-react";
import { useCallback } from "react";
import type { PickerRow } from "@/components/ui/picker";
import { Spinner } from "@/components/ui/spinner";
import {
  getPullRequestReviewerNodeId,
  usePullRequestMutationStore,
} from "@/features/pull-requests/state/pullRequestMutationStore";
import { cn } from "@/lib/utils";
import { getPullRequestCandidateTransport } from "@/transport/pull-request-candidates";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { PullRequestCandidateMenu } from "./PullRequestCandidateMenu";
import { safePullRequestHttpUrl } from "./safePullRequestHttpUrl";
import type { CandidateResult } from "./useCandidateLoad";
import { useTargetMutations } from "./useTargetMutations";

function reviewerName(target: PullRequestReviewerTarget): string {
  return target.kind === "user" ? target.actor.login : `${target.organization}/${target.slug}`;
}

function avatarUrl(target: PullRequestReviewerTarget): string | null {
  return target.kind === "user" && target.actor.avatarUrl ? safePullRequestHttpUrl(target.actor.avatarUrl) : null;
}

interface ReviewStateDisplay {
  word: string;
  icon: LucideIcon;
  tone: string;
}

const REVIEW_STATE: Record<PullRequestReviewer["state"], ReviewStateDisplay> = {
  approved: { word: "Approved", icon: Check, tone: "text-success" },
  changes_requested: { word: "Changes requested", icon: CircleX, tone: "text-error" },
  requested: { word: "Review requested", icon: Clock, tone: "text-muted" },
  pending: { word: "Review pending", icon: Clock, tone: "text-muted" },
  commented: { word: "Commented", icon: MessageCircle, tone: "text-muted" },
  dismissed: { word: "Dismissed", icon: CircleMinus, tone: "text-muted" },
};

/** The circle a reviewer is drawn with: their avatar, or the first letter of their name. */
function ReviewerAvatar({ target }: { target: PullRequestReviewerTarget }) {
  const url = avatarUrl(target);
  if (url) return <img src={url} alt="" className="size-4 shrink-0 rounded-full object-cover" />;
  return (
    <span
      aria-hidden
      className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-hover text-caption font-medium uppercase leading-none text-muted"
    >
      {reviewerName(target).charAt(0)}
    </span>
  );
}

function ReviewerLine({ reviewer }: { reviewer: PullRequestReviewer }) {
  const { word, icon: Icon, tone } = REVIEW_STATE[reviewer.state];
  return (
    <li
      data-review-state={reviewer.state}
      className="flex min-h-5 min-w-0 items-center gap-2 text-caption"
    >
      <ReviewerAvatar target={reviewer.target} />
      <span className="min-w-0 text-fade text-ink">{reviewerName(reviewer.target)}</span>
      <span className={cn("inline-flex shrink-0 items-center gap-1", tone)}>
        <Icon size={12} aria-hidden />
        {word}
      </span>
    </li>
  );
}

/** Props for the Summary's Reviewers row. */
export interface PullRequestReviewersProps {
  detail: Pick<PullRequestDetail, "identity" | "state" | "author" | "reviewers">;
  /** The snapshot a write confirms; null while the head or base is unknown, which keeps the menu closed. */
  expected: PullRequestMutationExpected | null;
  mutationTransport?: PullRequestMutationTransport;
  readTransport?: PullRequestTransport;
  onRefresh?: () => Promise<boolean> | boolean;
}

function requestedIds(reviewers: readonly PullRequestReviewer[]): ReadonlySet<string> {
  return new Set(
    reviewers.filter((reviewer) => reviewer.state === "requested").map((reviewer) => getPullRequestReviewerNodeId(reviewer.target)),
  );
}

function searchText(target: PullRequestReviewerTarget): string[] {
  return target.kind === "user" ? [target.actor.login] : [target.organization, target.slug];
}

async function loadReviewerCandidates(
  identity: PullRequestIdentity,
  authorNodeId: string | undefined,
): Promise<CandidateResult<PullRequestReviewerTarget>> {
  const result = await getPullRequestCandidateTransport().reviewerCandidates({ identity });
  if (!result.ok) return result;
  return {
    ok: true,
    // GitHub refuses a review request to the author, so the author is never offered.
    items: result.candidates.filter((target) => getPullRequestReviewerNodeId(target) !== authorNodeId),
    ...(result.teamsOmitted ? { notice: "Teams are unavailable: the GitHub token lacks read:org." } : {}),
  };
}

/**
 * The Summary's Reviewers row: who was asked to review and what each decided, then a menu to ask someone else.
 * A person already asked is checked, and choosing them again withdraws the request, as the prototype's menu toggles.
 * A person who already reviewed is not checked and can be asked again; the menu never withdraws a review.
 */
export function PullRequestReviewers({ detail, expected, mutationTransport, readTransport, onRefresh }: PullRequestReviewersProps) {
  const { identity } = detail;
  const mutations = useTargetMutations({
    identity,
    expected,
    effects: ["requestReview", "removeReviewRequest"],
    mutationTransport,
    readTransport,
    onRefresh,
  });
  const authorNodeId = detail.author?.providerNodeId;
  const requested = requestedIds(detail.reviewers);
  const disabledReason =
    detail.state !== "open" ? "Only an open pull request takes review requests" : expected === null ? "Pull request is still loading" : null;

  const load = useCallback(() => loadReviewerCandidates(identity, authorNodeId), [identity, authorNodeId]);
  const rowOf = (target: PullRequestReviewerTarget): PickerRow => {
    const id = getPullRequestReviewerNodeId(target);
    const submitting = mutations.isSubmitting(id);
    const asked = requested.has(id);
    return {
      key: id,
      name: reviewerName(target),
      icon: submitting
        ? <Spinner size={12} aria-label={asked ? "Withdrawing review request" : "Requesting review"} />
        : <ReviewerAvatar target={target} />,
      // A row stays checked while its withdrawal is in flight, because GitHub has not yet confirmed it.
      selected: asked || submitting,
      disabled: submitting || !mutations.ready,
    };
  };
  const onPick = (target: PullRequestReviewerTarget): void => {
    if (!expected) return;
    const id = getPullRequestReviewerNodeId(target);
    const mutationStore = usePullRequestMutationStore.getState();
    const dependencies = { mutationTransport, readTransport };
    if (requested.has(id)) {
      mutations.start("removeReviewRequest", id, () =>
        mutationStore.removeReviewRequest({ identity, expected, reviewer: target }, dependencies),
      );
      return;
    }
    mutations.start("requestReview", id, () =>
      mutationStore.requestReview({ identity, expected, reviewer: target }, dependencies),
    );
  };

  return (
    <>
      <dt className="flex min-h-6 items-center gap-2 self-start text-muted">
        <Users size={14} aria-hidden className="shrink-0" />
        Reviewers
      </dt>
      <dd className="m-0 flex min-h-6 min-w-0 flex-wrap items-start gap-1.5">
        {detail.reviewers.length > 0 ? (
          <ul aria-label="Reviewers" className="m-0 flex min-w-0 list-none flex-col gap-1 p-0 pt-0.5">
            {detail.reviewers.map((reviewer) => (
              <ReviewerLine key={getPullRequestReviewerNodeId(reviewer.target)} reviewer={reviewer} />
            ))}
          </ul>
        ) : (
          <span className="text-caption leading-6 text-muted">None</span>
        )}
        <PullRequestCandidateMenu
          label="Request review"
          icon={<UserPlus size={14} aria-hidden />}
          searchPlaceholder="Search people and teams"
          noun="reviewers"
          disabledReason={disabledReason}
          load={load}
          rowOf={rowOf}
          searchText={searchText}
          onPick={onPick}
          mutations={mutations}
          onRefresh={onRefresh}
        />
      </dd>
    </>
  );
}

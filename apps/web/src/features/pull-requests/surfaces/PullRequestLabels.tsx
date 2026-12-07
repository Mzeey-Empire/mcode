import type {
  PullRequestDetail,
  PullRequestIdentity,
  PullRequestLabel,
  PullRequestMutationExpected,
} from "@mcode/contracts/pull-requests";
import { Tag } from "lucide-react";
import { useCallback } from "react";
import { Badge } from "@/components/ui/badge";
import type { PickerRow } from "@/components/ui/picker";
import { Spinner } from "@/components/ui/spinner";
import { usePullRequestMutationStore } from "@/features/pull-requests/state/pullRequestMutationStore";
import { getPullRequestCandidateTransport } from "@/transport/pull-request-candidates";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { PullRequestCandidateMenu } from "./PullRequestCandidateMenu";
import type { CandidateResult } from "./useCandidateLoad";
import { useTargetMutations } from "./useTargetMutations";

/** Props for the Summary's Labels row. */
export interface PullRequestLabelsProps {
  /** `labels` is absent when the server predates labels; the row then has nothing true to show. */
  detail: Pick<PullRequestDetail, "identity" | "labels">;
  /** The snapshot a write confirms; null while the head or base is unknown, which keeps the menu closed. */
  expected: PullRequestMutationExpected | null;
  mutationTransport?: PullRequestMutationTransport;
  readTransport?: PullRequestTransport;
  onRefresh?: () => Promise<boolean> | boolean;
}

function searchText(label: PullRequestLabel): string[] {
  return [label.name];
}

async function loadLabelCandidates(identity: PullRequestIdentity): Promise<CandidateResult<PullRequestLabel>> {
  const result = await getPullRequestCandidateTransport().labelCandidates({ identity });
  return result.ok ? { ok: true, items: result.labels } : result;
}

/**
 * The Summary's Labels row: the labels on the pull request, then a menu that puts one on or takes it off.
 * Labels GitHub holds but the menu's first 100 do not list stay on the row and cannot be toggled there.
 */
export function PullRequestLabels({ detail, expected, mutationTransport, readTransport, onRefresh }: PullRequestLabelsProps) {
  const { identity, labels } = detail;
  const mutations = useTargetMutations({
    identity,
    expected,
    effects: ["addLabel", "removeLabel"],
    mutationTransport,
    readTransport,
    onRefresh,
  });
  const load = useCallback(() => loadLabelCandidates(identity), [identity]);
  if (!labels) return null;

  const carried = new Set(labels.map((label) => label.providerNodeId));
  const rowOf = (label: PullRequestLabel): PickerRow => {
    const submitting = mutations.isSubmitting(label.providerNodeId);
    return {
      key: label.providerNodeId,
      name: label.name,
      ...(submitting ? { icon: <Spinner size={12} aria-label="Saving label" /> } : {}),
      selected: carried.has(label.providerNodeId),
      disabled: submitting || !mutations.ready,
    };
  };
  const onPick = (label: PullRequestLabel): void => {
    if (!expected) return;
    const store = usePullRequestMutationStore.getState();
    const request = { identity, expected, label };
    const dependencies = { mutationTransport, readTransport };
    if (carried.has(label.providerNodeId)) {
      mutations.start("removeLabel", label.providerNodeId, () => store.removeLabel(request, dependencies));
    } else {
      mutations.start("addLabel", label.providerNodeId, () => store.addLabel(request, dependencies));
    }
  };

  return (
    <>
      <dt className="flex min-h-6 items-center gap-2 self-start text-muted">
        <Tag size={14} aria-hidden className="shrink-0" />
        Labels
      </dt>
      <dd className="m-0 flex min-h-6 min-w-0 flex-wrap items-start gap-1.5">
        {labels.length > 0 ? (
          labels.map((label) => (
            <Badge key={label.providerNodeId} variant="secondary" size="compact" className="border-0">
              {label.name}
            </Badge>
          ))
        ) : (
          <span className="text-caption leading-6 text-muted">None</span>
        )}
        <PullRequestCandidateMenu
          label="Add label"
          icon={<Tag size={14} aria-hidden />}
          searchPlaceholder="Search labels"
          noun="labels"
          disabledReason={expected === null ? "Pull request is still loading" : null}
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

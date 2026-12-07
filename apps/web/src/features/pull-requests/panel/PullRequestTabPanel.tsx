import { ArrowLeft } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";
import { PanelHeaderSlot, PanelToolGlyph } from "@/components/panels/shell/PanelHeader";
import { Button } from "@/components/ui/button";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useElementWidth } from "@/hooks/useElementWidth";
import { PULL_REQUEST_LIST_TAB_ID, useDiffStore } from "@/stores/diffStore";
import { getPullRequestDetailKey, usePullRequestDetailStore } from "../state/pullRequestDetailStore";
import { openPullRequestOnScreen } from "../state/pull-request-screen";
import { PullRequestDetailLoadingBody, PullRequestDetailPane } from "../surfaces/PullRequestDetailPane";
import { PullRequestDetailToolbar } from "../surfaces/PullRequestDetailToolbar";
import type { PullRequestKnownHead } from "../surfaces/pull-request-known-head";
import { githubPullRequestUrl, PullRequestUnavailable } from "../surfaces/PullRequestUnavailable";
import { useThreadLinkSlots, type ThreadLinkSlots } from "./PullRequestThreadLinkControls";
import { linkTabEntryId, parsePullRequestTabEntryId, threadOwnRepository } from "./pull-request-tab-id";
import { usePullRequestPanelStore } from "./pullRequestPanelStore";

const NARROW_PANEL_WIDTH = 480;

/** Props for {@link PullRequestTabPanel}. */
export interface PullRequestTabPanelProps {
  readonly workspaceId: string;
  readonly threadId: string;
  /** The tab's id: `owner/repository#number`, lowercased. */
  readonly entryId: string;
}

/**
 * Back to the list. It takes the place of the list header's "Pull requests", glyph slot and text alike, so
 * moving between the list and a pull request leaves that text where it was.
 */
function BackToPullRequests({ onBack }: { onBack: () => void }) {
  return (
    <PanelHeaderSlot slot="leading">
      <Button
        type="button"
        variant="ghost"
        size="compact"
        aria-label="Back to Pull requests"
        className="h-8 min-w-0 gap-0 px-0 pr-3 text-sm/5 font-medium text-ink"
        onClick={onBack}
      >
        <PanelToolGlyph>
          <ArrowLeft aria-hidden />
        </PanelToolGlyph>
        <span className="text-fade min-w-0">Pull requests</span>
      </Button>
    </PanelHeaderSlot>
  );
}

function TabFrame({ onBack, children, frameRef }: { onBack: () => void; children: ReactNode; frameRef: React.RefObject<HTMLDivElement | null> }) {
  return (
    <div ref={frameRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <BackToPullRequests onBack={onBack} />
      {children}
    </div>
  );
}

function withLinkedSpelling<T extends { owner: string; repository: string }>(target: T, linkedRepository: string | null): T {
  const [owner, repository] = linkedRepository?.split("/") ?? [];
  const sameName = `${owner}/${repository}`.toLowerCase() === `${target.owner}/${target.repository}`.toLowerCase();
  return owner && repository && sameName ? { ...target, owner, repository } : target;
}

function LookupShell({
  entryId,
  linkedRepository,
  ownRepository,
  failure,
  onRetry,
  unavailableActions,
}: {
  entryId: string;
  /** The repository as the thread's link spells it, so the name keeps its capitals before the lookup returns them. */
  linkedRepository: string | null;
  ownRepository: string | null;
  failure: string | null;
  onRetry: () => void;
  /** Unlink for a stored link; it is built from the tab id, so it works while the lookup fails. */
  unavailableActions: ThreadLinkSlots["unavailableActions"];
}) {
  const parsed = parsePullRequestTabEntryId(entryId);
  if (!parsed) return null;
  const target = withLinkedSpelling(parsed, linkedRepository);
  const repository = `${target.owner}/${target.repository}`;
  return (
    <section aria-label="Pull request detail" data-placement="panel" className="pr-detail flex min-h-0 min-w-0 flex-1 flex-col bg-page">
      <PullRequestDetailToolbar
        identity={target}
        model={null}
        unavailable={failure !== null}
        placement="panel"
        ownRepository={ownRepository}
      />
      {failure === null ? (
        <PullRequestDetailLoadingBody />
      ) : (
        <PullRequestUnavailable
          repository={repository}
          number={target.number}
          url={githubPullRequestUrl(repository, target.number)}
          reason={failure}
          onRetry={onRetry}
          actions={unavailableActions}
        />
      )}
    </section>
  );
}

/**
 * Shows the resolved pull request on this thread's detail surface, and lets the surface go when the tab does.
 * The panel and the Pull requests screen are separate surfaces, so each reads the same pull request without
 * cancelling the other's reads.
 */
function ResolvedPullRequest({
  threadId,
  known,
  ownRepository,
  slots,
  isNarrow,
  onBack,
}: {
  threadId: string;
  known: PullRequestKnownHead;
  ownRepository: string | null;
  slots: ThreadLinkSlots;
  isNarrow: boolean;
  onBack: () => void;
}) {
  const surface = `thread:${threadId}` as const;
  const key = getPullRequestDetailKey(known.identity);
  const { identity } = known;
  useEffect(() => {
    usePullRequestDetailStore.getState().open(surface, identity);
    return () => usePullRequestDetailStore.getState().close(surface);
  }, [surface, identity]);
  // The pane reads the entry the effect opens, so the first paint waits for it instead of flashing empty.
  const shown = usePullRequestDetailStore((state) => state.surfaces[surface] === key);
  if (!shown) return <PullRequestDetailLoadingBody />;
  return (
    <PullRequestDetailPane
      identityKey={key}
      known={known}
      placement="panel"
      ownRepository={ownRepository}
      threadId={threadId}
      slots={slots}
      onOpenInPullRequests={() => openPullRequestOnScreen(identity)}
      isNarrow={isNarrow}
      onClose={onBack}
    />
  );
}

/**
 * One pull request's tab. It looks up the full identity first (loading, then ready or unavailable), then hands
 * the identity to the shared detail view. Everything that can fail here stays inside the tab: the list and
 * every other tab keep their own state.
 */
export function PullRequestTabPanel({ workspaceId, threadId, entryId }: PullRequestTabPanelProps) {
  const frameRef = useRef<HTMLDivElement>(null);
  const width = useElementWidth(frameRef, entryId, NARROW_PANEL_WIDTH);
  const resolution = usePullRequestPanelStore((state) => state.resolutions[entryId]);
  const resolve = usePullRequestPanelStore((state) => state.resolve);
  const ownRepository = useWorkspaceStore((state) =>
    threadOwnRepository(state.threads.find((thread) => thread.id === threadId)?.pull_requests ?? []),
  );
  const linkedRepository = useWorkspaceStore(
    (state) =>
      state.threads
        .find((thread) => thread.id === threadId)
        ?.pull_requests.find((link) => linkTabEntryId(link) === entryId)?.repository ?? null,
  );
  const slots = useThreadLinkSlots(threadId, entryId, ownRepository);
  useEffect(() => {
    void resolve(entryId);
  }, [resolve, entryId]);
  const goBack = (): void => useDiffStore.getState().setRightPanelTabInstance(workspaceId, threadId, PULL_REQUEST_LIST_TAB_ID);

  return (
    <TabFrame onBack={goBack} frameRef={frameRef}>
      {resolution?.status === "resolved" ? (
        <ResolvedPullRequest
          threadId={threadId}
          known={resolution.known}
          ownRepository={ownRepository}
          slots={slots}
          isNarrow={width > 0 && width < NARROW_PANEL_WIDTH}
          onBack={goBack}
        />
      ) : (
        <LookupShell
          entryId={entryId}
          linkedRepository={linkedRepository}
          ownRepository={ownRepository}
          failure={resolution?.status === "failed" ? resolution.message : null}
          onRetry={() => void resolve(entryId)}
          unavailableActions={slots.unavailableActions}
        />
      )}
    </TabFrame>
  );
}

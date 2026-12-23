import type { ProviderId } from "@mcode/contracts/providers/interfaces";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { signInToSignedOutProvider } from "@/features/providers/sign-in";
import { useDevThreadTools } from "@/stores/dev-thread-tools";
import { TurnEndNotice, type TurnEndActionHandlers } from "./TurnEndNotice";
import { noteRetryFocus } from "./retry-focus";
import { replayFailureNotice, type TurnEndNoticeView } from "./turn-ending-notice";
import { useTurnActionRequest } from "./useTurnActionRequest";
import { useTurnResume } from "./useTurnResume";
import { useTurnRetry } from "./useTurnRetry";

/** Props for {@link ThreadTurnEndNotice}. */
export interface ThreadTurnEndNoticeProps {
  threadId: string;
  /** Latest attempt's turn id, which Retry and Resume target. */
  turnId: string;
  /** The thread's provider, which Sign in targets; Sign in is hidden when it is null. */
  providerId: ProviderId | null;
  notice: TurnEndNoticeView;
}

/** A thread's turn end notice with Retry, Resume, and Sign in wired to the server and the provider status store. */
export function ThreadTurnEndNotice({ threadId, turnId, providerId, notice }: ThreadTurnEndNoticeProps) {
  const retry = useTurnRetry(threadId, turnId);
  const resume = useTurnResume(threadId, turnId);
  const owner = useDevThreadTools((state) => state.threads.get(threadId));
  const restart = useTurnActionRequest();
  // A transcript kept for a thread that is not open, such as the failed attempt a Retry replaced, is hidden:
  // its notice must not stay a live region next to the open thread's.
  const open = useWorkspaceStore((state) => state.activeThreadId === threadId);
  const shown = owner ? replayFailureNotice(notice, owner.failure) : notice;
  // Resume takes an optional model, so the click event must not reach it.
  const actions: TurnEndActionHandlers = owner
    ? { retry: () => { noteRetryFocus(shown); restart.run(owner.retryTurn); } }
    : { retry: retry.retry, resume: () => resume.resume() };
  if (providerId && !owner) actions.sign_in = () => signInToSignedOutProvider(providerId);
  // The owner's Retry replaces the failed thread, so until that thread goes the same notice answers the click.
  // It stays one element, so Retry keeps its place and focus from stopped to restarting and back.
  return (
    <TurnEndNotice
      notice={shown}
      actions={actions}
      pending={retry.pending || resume.pending}
      error={retry.error ?? resume.error ?? restart.error}
      restarting={owner !== undefined && restart.pending}
      live={open}
    />
  );
}

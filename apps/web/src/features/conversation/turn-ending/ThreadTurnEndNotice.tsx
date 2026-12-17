import type { ProviderId } from "@mcode/contracts/providers/interfaces";
import { signInToSignedOutProvider } from "@/features/providers/sign-in";
import { useDevThreadTools } from "@/stores/dev-thread-tools";
import { RestartingTurnEndNotice, TurnEndNotice, type TurnEndActionHandlers } from "./TurnEndNotice";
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
  // The owner's Retry replaces the failed thread, so the notice answers the click until that thread goes.
  if (owner && restart.pending) return <RestartingTurnEndNotice />;
  // Resume takes an optional model, so the click event must not reach it.
  const actions: TurnEndActionHandlers = owner
    ? { retry: () => { noteRetryFocus(); restart.run(owner.retryTurn); } }
    : { retry: retry.retry, resume: () => resume.resume() };
  if (providerId && !owner) actions.sign_in = () => signInToSignedOutProvider(providerId);
  return (
    <TurnEndNotice
      notice={owner ? replayFailureNotice(notice, owner.failure) : notice}
      actions={actions}
      pending={retry.pending || resume.pending}
      error={retry.error ?? resume.error ?? restart.error}
    />
  );
}

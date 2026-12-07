import type {
  PullRequestConversationItem,
  PullRequestIdentity,
  PullRequestMutationExpected,
} from "@mcode/contracts/pull-requests";
import { createContext, useContext } from "react";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";

/** What a review thread boxed under a diff line needs to resolve, reply, and send itself to an agent. */
export interface PullRequestCodeThreadContextValue {
  identity: PullRequestIdentity;
  expected: PullRequestMutationExpected | null;
  mutationTransport?: PullRequestMutationTransport;
  readTransport?: PullRequestTransport;
  onRefresh?: () => Promise<boolean> | boolean;
  onSendToAgent?: (item: Extract<PullRequestConversationItem, { kind: "review_thread" }>) => void;
}

const PullRequestCodeThreadContext = createContext<PullRequestCodeThreadContextValue | null>(null);

/** Hands the Code tab's thread actions to the boxed threads without threading them through every diff layer. */
export const PullRequestCodeThreadProvider = PullRequestCodeThreadContext.Provider;

/** The thread actions of the enclosing Code tab. Throws outside it: a boxed thread has nowhere to send its actions. */
export function usePullRequestCodeThreadContext(): PullRequestCodeThreadContextValue {
  const value = useContext(PullRequestCodeThreadContext);
  if (!value) throw new Error("Boxed review threads need a PullRequestCodeThreadProvider.");
  return value;
}

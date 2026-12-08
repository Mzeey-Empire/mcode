import { createContext, useContext, type ReactNode } from "react";

const NONE: ReadonlySet<string> = new Set();
const StillRunningAgentsContext = createContext<ReadonlySet<string>>(NONE);

/**
 * Supplies the roster entry ids that Still running holds, in any phase. The log's Subagents group leaves them
 * out, so no agent shows twice and a tile reaches the log only after it has left Still running.
 */
export function StillRunningAgentsProvider({ ids, children }: { readonly ids: ReadonlySet<string>; readonly children: ReactNode }) {
  return <StillRunningAgentsContext.Provider value={ids}>{children}</StillRunningAgentsContext.Provider>;
}

/** The roster entry ids the log's Subagents group must leave out. */
export function useStillRunningAgentIds(): ReadonlySet<string> {
  return useContext(StillRunningAgentsContext);
}

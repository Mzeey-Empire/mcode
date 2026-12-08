import { createContext, useContext, type ReactNode } from "react";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";

const SubagentProviderContext = createContext<string | undefined>(undefined);
const SubagentThreadContext = createContext<string | undefined>(undefined);
const SubagentLiveTurnContext = createContext(false);

/**
 * Supplies the provider that subagents under `threadId` show. Subagent threads
 * are provider-native, so they share their parent thread's provider. Canonical
 * child threads are not workspace threads, so a child transcript inherits the
 * provider from the enclosing scope.
 */
export function SubagentProviderScope({
  threadId,
  isLive = false,
  children,
}: {
  readonly threadId: string | null | undefined;
  readonly isLive?: boolean;
  readonly children: ReactNode;
}) {
  const inherited = useContext(SubagentProviderContext);
  const inheritedThreadId = useContext(SubagentThreadContext);
  const own = useWorkspaceStore((state) => (
    threadId ? state.threads.find((thread) => thread.id === threadId)?.provider : undefined
  ));
  return (
    <SubagentProviderContext.Provider value={own ?? inherited}>
      <SubagentThreadContext.Provider value={threadId ?? inheritedThreadId}>
        <SubagentLiveTurnContext.Provider value={isLive}>
          {children}
        </SubagentLiveTurnContext.Provider>
      </SubagentThreadContext.Provider>
    </SubagentProviderContext.Provider>
  );
}

/** Provider id for subagents in the current scope, or an empty string when unknown. */
export function useSubagentProvider(): string {
  return useContext(SubagentProviderContext) ?? "";
}

/** Parent whose authoritative roster supplies the current narrative's subagents. */
export function useSubagentThreadId(): string | undefined {
  return useContext(SubagentThreadContext);
}

/** Whether newly arriving tiles belong to a live parent turn. */
export function useSubagentLiveTurn(): boolean {
  return useContext(SubagentLiveTurnContext);
}

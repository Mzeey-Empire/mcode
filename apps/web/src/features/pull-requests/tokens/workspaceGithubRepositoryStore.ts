import { useEffect } from "react";
import { create } from "zustand";
import { githubRepositoryOfWebUrl } from "@/features/conversation/composer/execution/pull-request-pick";
import { getTransport } from "@/transport";

/** State of the per-workspace cache of each project's GitHub repository. */
interface WorkspaceGithubRepositoryState {
  /** `owner/name` (lowercase) by workspace id; null when its origin is not on GitHub. */
  readonly repositories: Readonly<Record<string, string | null>>;
  readonly pending: Readonly<Record<string, boolean>>;
  read: (workspaceId: string) => Promise<void>;
}

/**
 * The GitHub repository of each workspace's origin remote, read once. Every PR token in a long thread asks for it,
 * and one local git read answers them all. The read is local: it never reaches GitHub. A failed read stays unread,
 * so a later token asks again.
 */
export const useWorkspaceGithubRepositoryStore = create<WorkspaceGithubRepositoryState>((set, get) => ({
  repositories: {},
  pending: {},

  read: async (workspaceId) => {
    const { repositories, pending } = get();
    if (workspaceId in repositories || pending[workspaceId]) return;
    set((state) => ({ pending: { ...state.pending, [workspaceId]: true } }));
    let repository: string | null | undefined;
    try {
      repository = githubRepositoryOfWebUrl((await getTransport().getRemoteUrl(workspaceId)).webUrl);
    } catch {
      repository = undefined;
    }
    set((state) => ({
      pending: { ...state.pending, [workspaceId]: false },
      ...(repository === undefined ? {} : { repositories: { ...state.repositories, [workspaceId]: repository } }),
    }));
  },
}));

/**
 * The workspace's GitHub repository (`owner/name`, lowercase): null when its origin is not on GitHub, and
 * undefined until it is read, or when the workspace is unknown.
 */
export function useWorkspaceGithubRepository(workspaceId: string | null | undefined): string | null | undefined {
  const known = useWorkspaceGithubRepositoryStore((state) => (workspaceId ? state.repositories[workspaceId] : undefined));
  useEffect(() => {
    if (workspaceId) void useWorkspaceGithubRepositoryStore.getState().read(workspaceId);
  }, [workspaceId]);
  return known;
}

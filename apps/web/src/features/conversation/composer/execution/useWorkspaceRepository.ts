import { useEffect, useState } from "react";
import { getTransport } from "@/transport";
import { githubRepositoryOfWebUrl } from "./pull-request-pick";

/**
 * The project's GitHub repository (`owner/name`, lowercase) read from its origin remote. `null` when origin is not
 * on GitHub, and `undefined` while it is unread or when `enabled` is false, so a composer with no pull request
 * picked asks nothing. A failed read leaves it unread: the server checks the pick again at Send.
 */
export function useWorkspaceRepository(workspaceId: string | undefined, enabled: boolean): string | null | undefined {
  const [read, setRead] = useState<{ workspaceId: string; repository: string | null } | null>(null);

  useEffect(() => {
    if (!enabled || !workspaceId) return;
    let cancelled = false;
    getTransport().getRemoteUrl(workspaceId).then(
      (remote) => {
        if (!cancelled) setRead({ workspaceId, repository: githubRepositoryOfWebUrl(remote.webUrl) });
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [enabled, workspaceId]);

  if (!enabled || read === null || read.workspaceId !== workspaceId) return undefined;
  return read.repository;
}

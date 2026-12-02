import { useEffect, useRef } from "react";

/** A file to show in Code, asked for from another tab, with the review thread that led there. */
export interface PullRequestCodeReveal {
  path: string;
  threadId: string;
}

/** A pending reveal and the callback that clears it, so a request outlives the tab that made it. */
export interface PullRequestCodeRevealRequest {
  reveal: PullRequestCodeReveal | null;
  onHandled: () => void;
}

interface UsePullRequestCodeRevealInput {
  request: PullRequestCodeRevealRequest | undefined;
  /** True once Code holds this pull request's own snapshot, not the one a previous pull request left behind. */
  snapshotReady: boolean;
  /** The changed files Code has loaded. */
  filePaths: readonly string[];
  /** True once the file read finished, successfully or not, so a file that is not in the change can stop waiting. */
  filesSettled: boolean;
  /** Expands the file and makes it the active one. */
  activateFile: (path: string) => void;
}

/**
 * Carries out a reveal asked for from another tab once Code can show it: the file opens and becomes active,
 * then the request is cleared. A file that is not among the changed files clears the request without effect,
 * so the next visit to Code does not jump somewhere unexpected.
 */
export function usePullRequestCodeReveal({
  request,
  snapshotReady,
  filePaths,
  filesSettled,
  activateFile,
}: UsePullRequestCodeRevealInput): void {
  const activateRef = useRef(activateFile);
  activateRef.current = activateFile;
  const reveal = request?.reveal ?? null;
  const onHandled = request?.onHandled;
  const hasFile = reveal !== null && filePaths.includes(reveal.path);

  // Opening a file toggles it, so a repeated effect run (StrictMode, a re-render before the request clears) must not act twice.
  const actedOnRef = useRef<PullRequestCodeReveal | null>(null);

  useEffect(() => {
    if (!reveal || !snapshotReady || actedOnRef.current === reveal) return;
    if (hasFile) {
      actedOnRef.current = reveal;
      activateRef.current(reveal.path);
      onHandled?.();
    } else if (filesSettled) {
      actedOnRef.current = reveal;
      onHandled?.();
    }
  }, [reveal, snapshotReady, hasFile, filesSettled, onHandled]);
}

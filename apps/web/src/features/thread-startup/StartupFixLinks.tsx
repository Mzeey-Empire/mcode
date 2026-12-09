import type { ReactNode } from "react";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { cn } from "@/lib/utils";
import { useFixForThread } from "./useStartupFix";

/** A thread title that opens its thread. A button with the link role, because navigation here is app state and has no URL. */
export function ThreadLink({ threadId, children, className }: { readonly threadId: string; readonly children: ReactNode; readonly className?: string }) {
  const open = useWorkspaceStore((state) => state.setActiveThread);
  return (
    <button
      type="button"
      role="link"
      onClick={() => open(threadId)}
      className={cn("rounded-xs text-link hover:underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-focus", className)}
    >
      {children}
    </button>
  );
}

/** "From <parent>" on a fix thread, in full muted so it keeps 4.5:1 contrast. Draws nothing for any other thread or a parent this client cannot open. */
export function StartupFixParentLink({ threadId }: { readonly threadId: string }) {
  const fix = useFixForThread(threadId);
  const parent = useWorkspaceStore((state) => fix ? state.threads.find((thread) => thread.id === fix.parentThreadId) : undefined);
  if (!parent) return null;
  return (
    <p data-testid="startup-fix-parent" className="text-fade m-0 flex min-w-0 items-center justify-end gap-1 text-right font-mono text-caption text-muted [font-variant-ligatures:none]">
      From <ThreadLink threadId={parent.id}>{parent.title}</ThreadLink>
    </p>
  );
}

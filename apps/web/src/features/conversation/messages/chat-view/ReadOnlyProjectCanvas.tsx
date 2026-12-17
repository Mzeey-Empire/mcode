import { CanvasBreadcrumb } from "@/components/shell/CanvasBreadcrumb";
import { CanvasHeader } from "@/components/shell/CanvasHeader";

/**
 * What a project whose threads a development tool owns (Replays) shows while none is open. Starting a thread
 * there is not possible, so the new-thread question and its composer would offer something that cannot happen.
 */
export function ReadOnlyProjectCanvas({ projectName, workspaceId }: { readonly projectName: string | undefined; readonly workspaceId: string | undefined }) {
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <CanvasHeader>
        <CanvasBreadcrumb projectName={projectName} workspaceId={workspaceId}>
          <span aria-current="page" className="shrink-0 text-label text-ink">No thread open</span>
        </CanvasBreadcrumb>
      </CanvasHeader>
      <div className="flex min-h-0 flex-1 items-center justify-center px-8 text-center text-body text-muted">
        <p>Open a thread from the sidebar. Nothing starts from {projectName ?? "this project"}.</p>
      </div>
    </div>
  );
}

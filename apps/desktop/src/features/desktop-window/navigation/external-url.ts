import { ipcMain, shell } from "electron";
import { isMcodeWorkspacePreviewUrl } from "@mcode/contracts/models/workspace-preview-uri";
import type { BoundaryRunner } from "@mcode/shared/effect";
import { Effect } from "effect";

const EXTERNAL_PROTOCOLS = new Set(["https:", "http:", "mailto:"]);

/** The result of resolving a workspace-relative Preview URL. */
export type WorkspacePreviewUrlResolution =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly error: string };

/** Resolves a workspace-relative Preview URL through the Preview feature. */
export type WorkspacePreviewUrlResolver = (
  url: string,
  workspacePath: string | null,
) => Promise<WorkspacePreviewUrlResolution>;

/** Open an approved URL in the user's default system application. */
export function openExternalUrl(url: string): void {
  try {
    const parsed = new URL(url);
    if (EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
      shell.openExternal(parsed.href).catch((error: unknown) => {
        console.error(
          `[openIfAllowed] Failed to open ${parsed.protocol} URL: ${parsed.href}`,
          error,
        );
      });
    }
  } catch {
    // Invalid URL, ignore.
  }
}

/** Register the renderer bridge handler for external and workspace Preview URLs. */
export function registerExternalUrlHandler(
  resolveWorkspacePreviewUrl: WorkspacePreviewUrlResolver,
  runner?: BoundaryRunner<never>,
): () => void {
  let active = true;
  const open = async (_event: Electron.IpcMainInvokeEvent, url: unknown, workspacePath?: unknown) => {
      if (!active) return;
      const trimmed = typeof url === "string" ? url.trim() : "";
      if (!trimmed) return;
      if (isMcodeWorkspacePreviewUrl(trimmed)) {
        const workspace =
          typeof workspacePath === "string" && workspacePath.trim().length > 0
            ? workspacePath.trim()
            : null;
        const resolved = await resolveWorkspacePreviewUrl(trimmed, workspace);
        if (!active || !resolved.ok) return;
        void shell.openExternal(resolved.url).catch((error: unknown) => {
          console.error(
            `[open-external-url] Failed to open file URL: ${resolved.url}`,
            error,
          );
        });
        return;
      }
      openExternalUrl(trimmed);
    };
  ipcMain.handle("open-external-url", (event, url: unknown, workspacePath?: unknown) => runner ? runner.run(Effect.promise(() => open(event, url, workspacePath))) : open(event, url, workspacePath));
  return () => { active = false; ipcMain.removeHandler("open-external-url"); };
}

import type { WebContents } from "electron";
import { Data, Effect } from "effect";
import { runBoundary } from "@mcode/shared/effect";

class PreviewGuestLoadFailed extends Data.TaggedError("PreviewGuestLoadFailed")<{
  readonly cause: unknown;
}> {}

/** Result of one URL load against an adopted Preview guest. */
export type PreviewGuestLoadResult =
  | { readonly status: "committed"; readonly url: string }
  | {
      readonly status: "failed";
      readonly url: string;
      readonly errorCode?: string;
      readonly errorNumber?: number;
    };

function errorRecord(cause: unknown): Record<string, unknown> {
  return typeof cause === "object" && cause !== null ? cause as Record<string, unknown> : {};
}

function currentGuestUrl(webContents: WebContents, fallback: string): string {
  const currentUrl = webContents.getURL();
  return currentUrl.length > 0 ? currentUrl : fallback;
}

function isCommittedAbortedLoad(
  cause: unknown,
  webContents: WebContents,
  requestedUrl: string,
  previousUrl: string,
): boolean {
  const error = errorRecord(cause);
  if (error.code !== "ERR_ABORTED" && error.errno !== -3) return false;
  const committedUrl = webContents.getURL();
  if (!committedUrl || committedUrl.startsWith("about:") || committedUrl.startsWith("chrome-error:")) {
    return false;
  }
  return committedUrl === requestedUrl || committedUrl !== previousUrl;
}

/** Loads one URL and treats an aborted load as successful only after a usable document commits. */
export function loadPreviewGuestUrl(
  webContents: WebContents,
  requestedUrl: string,
): Promise<PreviewGuestLoadResult> {
  return runBoundary(loadPreviewGuestUrlEffect(webContents, requestedUrl));
}

/** Loads within the caller's lifetime so interruption prevents reads of a destroyed guest. */
export function loadPreviewGuestUrlEffect(webContents: WebContents, requestedUrl: string): Effect.Effect<PreviewGuestLoadResult> {
  return Effect.suspend(() => {
    const previousUrl = webContents.getURL();
    return Effect.tryPromise({
      try: () => webContents.loadURL(requestedUrl),
      catch: (cause) => new PreviewGuestLoadFailed({ cause }),
    }).pipe(
      Effect.map((): PreviewGuestLoadResult => ({ status: "committed", url: currentGuestUrl(webContents, requestedUrl) })),
      Effect.catchTag("PreviewGuestLoadFailed", ({ cause }) => Effect.sync((): PreviewGuestLoadResult => {
        if (isCommittedAbortedLoad(cause, webContents, requestedUrl, previousUrl)) {
          return { status: "committed", url: currentGuestUrl(webContents, requestedUrl) };
        }
        const error = errorRecord(cause);
        const errorCode = typeof error.code === "string" && error.code.length > 0
          ? error.code.slice(0, 128)
          : undefined;
        const errorNumber = typeof error.errno === "number" && Number.isFinite(error.errno)
          ? error.errno
          : undefined;
        return {
          status: "failed",
          url: currentGuestUrl(webContents, previousUrl),
          ...(errorCode === undefined ? {} : { errorCode }),
          ...(errorNumber === undefined ? {} : { errorNumber }),
        };
      })),
    );
  });
}

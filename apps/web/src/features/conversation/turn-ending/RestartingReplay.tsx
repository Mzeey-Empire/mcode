import { Suspense } from "react";
import { LazyMarkdownContent } from "@/components/chat/LazyMarkdownContent";
import type { ReplayRestart } from "@/stores/dev-thread-tools";
import { ClampedUserText } from "../messages/ClampedUserText";
import { RestartingTurnEndNotice } from "./TurnEndNotice";

/**
 * What an empty transcript shows while a Retry restarts its recording: the recording's prompt where it will
 * reappear, and the restart notice under it, so the click does not blank the page.
 *
 * The prompt is drawn like the transcript's own user row (bubble, then a time line as tall as its action row), and
 * the gap to the notice is the two 8px rows the transcript puts there, so nothing moves when the real rows arrive.
 */
export function RestartingReplay({ prompt, promptAt }: ReplayRestart) {
  return (
    <div data-testid="restarting-replay" className="flex flex-col gap-4">
      {prompt ? (
        <div className="flex flex-col items-end gap-1.5">
          <div className="max-w-[min(82%,56rem)] min-w-0 space-y-1.5">
            <div className="overflow-hidden rounded-xl bg-selected px-4 py-2.5 text-body break-words text-ink [&_li]:leading-[inherit] [&_p]:leading-[inherit]">
              <ClampedUserText>
                <Suspense fallback={<p className="leading-relaxed whitespace-pre-wrap">{prompt}</p>}>
                  <LazyMarkdownContent content={prompt} isStreaming={false} variant="user" />
                </Suspense>
              </ClampedUserText>
            </div>
            <div className="flex h-7 items-center justify-end pr-1 font-mono text-xs text-muted tabular-nums">
              {promptAt ? <span>{new Date(promptAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span> : null}
            </div>
          </div>
        </div>
      ) : null}
      <RestartingTurnEndNotice />
    </div>
  );
}

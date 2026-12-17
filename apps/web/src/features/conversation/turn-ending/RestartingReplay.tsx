import { RestartingTurnEndNotice } from "./TurnEndNotice";

/**
 * What an empty transcript shows while a Retry restarts its recording: the recording's prompt where it will
 * reappear, and the restart notice under it, so the click does not blank the page.
 */
export function RestartingReplay({ prompt }: { prompt: string | null }) {
  return (
    <div data-testid="restarting-replay" className="flex flex-col gap-6 py-2">
      {prompt ? (
        <div className="flex justify-end">
          <p className="max-w-[min(82%,56rem)] overflow-hidden rounded-xl bg-selected px-4 py-2.5 text-body break-words whitespace-pre-wrap text-ink">{prompt}</p>
        </div>
      ) : null}
      <RestartingTurnEndNotice />
    </div>
  );
}

import { useCallback, useState } from "react";
import { X } from "lucide-react";
import type { ActionStopMarker } from "@mcode/contracts/models/message";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useProjectActionStore } from "@/features/projects/environment/state/project-action-store";
import { applyActionRun } from "@/features/terminal";
import { useToastStore } from "@/stores/toastStore";
import { getTransport, type Message } from "@/transport";
import { MarkSlot, StatusMark, TEXT_ACTION_CLASS } from "./StartupStepsTrail";
import { formatStartupDuration } from "./startup-step-copy";
import { openStartupSetupTerminal } from "./useStartupActions";

function showFailure(title: string, error: unknown): void {
  useToastStore.getState().show({ kind: "failed", title, meta: error instanceof Error ? error.message : String(error) });
}

function stopMeta(marker: ActionStopMarker): string {
  const ran = `ran ${formatStartupDuration(Date.parse(marker.stoppedAt) - Date.parse(marker.startedAt))}`;
  return marker.exitCode === null ? ran : `exit ${marker.exitCode} · ${ran}`;
}

function usePendingCall(call: () => Promise<void>, failureTitle: string): { readonly pending: boolean; readonly run: () => void } {
  const [pending, setPending] = useState(false);
  const run = useCallback(() => {
    setPending(true);
    call().catch((error: unknown) => showFailure(failureTitle, error)).finally(() => setPending(false));
  }, [call, failureTitle]);
  return { pending, run };
}

/**
 * The stopped run's terminal while it still exists. A newer run of the same action replaces the retained
 * run, and a closed terminal has a null session, so either one hides Open terminal.
 */
function useStoppedRunTerminal(threadId: string, marker: ActionStopMarker) {
  // Select the stored run itself: a fresh object per call would never settle useSyncExternalStore.
  const run = useProjectActionStore((state) => state.runsByThread[threadId]?.[marker.actionId]);
  return run?.runId === marker.runId && run.terminalSessionId !== null ? { workspaceId: run.workspaceId, terminalSessionId: run.terminalSessionId } : null;
}

function DismissButton({ pending, onDismiss }: { readonly pending: boolean; readonly onDismiss: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={(
          <Button type="button" variant="ghost" size="icon-compact" aria-label="Dismiss" loading={pending} onClick={onDismiss}>
            <X aria-hidden />
          </Button>
        )}
      />
      <TooltipContent side="bottom" className="text-caption">Dismiss</TooltipContent>
    </Tooltip>
  );
}

function StopNoteActions({ threadId, marker, dismissPending }: { readonly threadId: string; readonly marker: ActionStopMarker; readonly dismissPending: boolean }) {
  const terminal = useStoppedRunTerminal(threadId, marker);
  const restartCall = useCallback(async () => {
    applyActionRun(await getTransport().restartWorkspaceAction(threadId, marker.actionId), { focus: false });
  }, [threadId, marker.actionId]);
  const restart = usePendingCall(restartCall, `Couldn't restart ${marker.actionName}. Try again.`);
  return (
    <div className="flex flex-wrap items-center gap-x-[13px] gap-y-1 pl-6 pt-0.5">
      <div className="-ml-[9px] flex flex-wrap items-center gap-1">
        <Button type="button" variant="ghost" size="compact" className={TEXT_ACTION_CLASS} disabled={dismissPending} loading={restart.pending} onClick={restart.run}>Restart</Button>
        {terminal ? (
          <Button type="button" variant="ghost" size="compact" className={TEXT_ACTION_CLASS} onClick={() => openStartupSetupTerminal(terminal.workspaceId, threadId, terminal.terminalSessionId)}>Open terminal</Button>
        ) : null}
      </div>
    </div>
  );
}

function StoppedNote({ message, marker }: { readonly message: Message; readonly marker: ActionStopMarker }) {
  const dismissCall = useCallback(() => getTransport().dismissActionStop(message.thread_id, message.id), [message.thread_id, message.id]);
  const dismiss = usePendingCall(dismissCall, "Couldn't dismiss the note. Try again.");
  return (
    // Stored history must not announce on every mount, so the cause is a note, not an alert.
    <div role="note" data-testid="action-stop-note" className="flex flex-col gap-0.5 py-2 pl-1.5">
      <div className="flex h-6 items-center gap-[7px] text-caption">
        <span className="ml-px"><MarkSlot><StatusMark tone="failed" /></MarkSlot></span>
        <span className="min-w-0 flex-1 font-medium text-ink"><span className="font-mono">{marker.actionName}</span> stopped</span>
        <DismissButton pending={dismiss.pending} onDismiss={dismiss.run} />
      </div>
      <p className="ml-6 max-w-[56rem] whitespace-pre-wrap break-words rounded-md border border-border bg-panel px-2.5 py-1.5 font-mono text-code-small font-normal text-ink">{marker.causeLine}</p>
      <p className="pl-6 text-caption tabular-nums text-muted">{stopMeta(marker)}</p>
      <StopNoteActions threadId={message.thread_id} marker={marker} dismissPending={dismiss.pending} />
    </div>
  );
}

/**
 * A released startup action (a dev server) exited non-zero after the thread started. It sits in the narrative
 * where the action stopped, in the trail's failed-row grammar without the divider. It takes no focus and never
 * animates, and a dismissed marker renders nothing. Fix with agent is not offered here.
 */
export function ActionStopNote({ message }: { readonly message: Message }) {
  const marker = message.actionStop;
  if (!marker || marker.dismissedAt !== null) return null;
  return <StoppedNote message={message} marker={marker} />;
}

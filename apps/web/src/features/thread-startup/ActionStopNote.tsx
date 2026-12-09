import { useCallback, useState, type ReactNode } from "react";
import { Wrench, X } from "lucide-react";
import type { ActionStopMarker } from "@mcode/contracts/models/message";
import type { StartupFix } from "@mcode/contracts/startup-fix";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useProjectActionStore } from "@/features/projects/environment/state/project-action-store";
import { applyActionRun } from "@/features/terminal";
import { isThreadExecuting, useThreadStore } from "@/stores/threadStore";
import { useToastStore } from "@/stores/toastStore";
import { getTransport, type Message } from "@/transport";
import { FixingRow, FixOutcomeRow, MarkSlot, StatusMark, TEXT_ACTION_CLASS, useLiveNow } from "./StartupStepsTrail";
import { endedFix, type EndedStartupFix } from "./state/startup-fix-store";
import { formatStartupDuration } from "./startup-step-copy";
import { openStartupSetupTerminal } from "./useStartupActions";
import { useActionFix, useHasRunningFix, useStartFix, useStopFix } from "./useStartupFix";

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

/** Fix with agent in the Setup failed step's variant and copy; it starts a fix thread for this note's action. */
function FixWithAgentButton({ threadId, messageId }: { readonly threadId: string; readonly messageId: string }) {
  const fix = useStartFix(threadId, messageId);
  return (
    <Button type="button" variant="recovery" size="compact" className="px-3 text-caption" loading={fix.pending} onClick={fix.run}>
      <Wrench size={14} aria-hidden />
      Fix with agent
    </Button>
  );
}

/**
 * Whether the note offers Fix with agent. A running Turn may be mid-edit on the files that crashed the action, so
 * no second agent starts then, and the server runs one fix per thread. A completed fix restarted the action,
 * so its note is spent; a failed or stopped fix leaves the note open for another try.
 */
function useOffersFix(threadId: string, outcome: EndedStartupFix | undefined): boolean {
  const turnRunning = useThreadStore((state) => isThreadExecuting(threadId, state));
  const fixRunning = useHasRunningFix(threadId);
  return !turnRunning && !fixRunning && outcome?.state !== "completed";
}

function StopNoteActions({ threadId, messageId, marker, outcome, dismissPending }: { readonly threadId: string; readonly messageId: string; readonly marker: ActionStopMarker; readonly outcome: EndedStartupFix | undefined; readonly dismissPending: boolean }) {
  const currentRunId = useProjectActionStore((state) => state.runsByThread[threadId]?.[marker.actionId]?.runId);
  const superseded = currentRunId !== undefined && currentRunId !== marker.runId;
  const offersFix = useOffersFix(threadId, outcome);
  const terminal = useStoppedRunTerminal(threadId, marker);
  const restartCall = useCallback(async () => {
    applyActionRun(await getTransport().restartWorkspaceAction(threadId, marker.actionId, marker.runId), { focus: false });
  }, [threadId, marker.actionId, marker.runId]);
  const restart = usePendingCall(restartCall, `Couldn't restart ${marker.actionName}. Try again.`);
  return (
    <div className="flex flex-wrap items-center gap-x-[13px] gap-y-1 pl-6 pt-0.5">
      {offersFix && !superseded ? <FixWithAgentButton threadId={threadId} messageId={messageId} /> : null}
      <div className="-ml-[9px] flex flex-wrap items-center gap-1">
        {!superseded ? <Button type="button" variant="ghost" size="compact" className={TEXT_ACTION_CLASS} disabled={dismissPending} loading={restart.pending} onClick={restart.run}>Restart</Button> : null}
        {terminal ? (
          <Button type="button" variant="ghost" size="compact" className={TEXT_ACTION_CLASS} onClick={() => openStartupSetupTerminal(terminal.workspaceId, threadId, terminal.terminalSessionId)}>Open terminal</Button>
        ) : null}
      </div>
    </div>
  );
}

/** The note's frame: a note, not an alert, so stored history does not announce on every mount. */
function NoteFrame({ children }: { readonly children: ReactNode }) {
  return <div role="note" data-testid="action-stop-note" className="flex flex-col gap-0.5 py-2 pl-1.5">{children}</div>;
}

/** The note while a fix runs: the live Fixing row and Stop fix take the place of the cause and the action buttons. */
function FixingNote({ threadId, marker, fix }: { readonly threadId: string; readonly marker: ActionStopMarker; readonly fix: StartupFix }) {
  const now = useLiveNow(true);
  const stop = useStopFix(threadId);
  return (
    <NoteFrame>
      <div className="pl-px"><FixingRow fix={fix} now={now} actionName={marker.actionName} /></div>
      <div className="pl-6 pt-0.5">
        <div className="-ml-[9px] flex flex-wrap items-center gap-1">
          <Button type="button" variant="ghost" size="compact" className={TEXT_ACTION_CLASS} loading={stop.pending} onClick={stop.run}>Stop fix</Button>
        </div>
      </div>
    </NoteFrame>
  );
}

function StoppedNote({ message, marker, outcome }: { readonly message: Message; readonly marker: ActionStopMarker; readonly outcome: EndedStartupFix | undefined }) {
  const dismissCall = useCallback(() => getTransport().dismissActionStop(message.thread_id, message.id), [message.thread_id, message.id]);
  const dismiss = usePendingCall(dismissCall, "Couldn't dismiss the note. Try again.");
  return (
    <NoteFrame>
      {outcome ? <div className="pl-px"><FixOutcomeRow fix={outcome} actionName={marker.actionName} /></div> : null}
      <div className="flex h-6 items-center gap-[7px] text-caption">
        <span className="ml-px"><MarkSlot><StatusMark tone="failed" /></MarkSlot></span>
        <span className="min-w-0 flex-1 font-medium text-ink"><span className="font-mono">{marker.actionName}</span> stopped</span>
        <DismissButton pending={dismiss.pending} onDismiss={dismiss.run} />
      </div>
      <p className="ml-6 max-w-[56rem] whitespace-pre-wrap break-words rounded-md border border-border bg-panel px-2.5 py-1.5 font-mono text-code-small font-normal text-ink">{marker.causeLine}</p>
      <p className="pl-6 text-caption tabular-nums text-muted">{stopMeta(marker)}</p>
      <StopNoteActions threadId={message.thread_id} messageId={message.id} marker={marker} outcome={outcome} dismissPending={dismiss.pending} />
    </NoteFrame>
  );
}

function ActionStopBody({ message, marker }: { readonly message: Message; readonly marker: ActionStopMarker }) {
  const fix = useActionFix(message.thread_id, marker.runId);
  if (fix?.state === "running") return <FixingNote threadId={message.thread_id} marker={marker} fix={fix} />;
  return <StoppedNote message={message} marker={marker} outcome={endedFix(fix)} />;
}

/**
 * A released startup action (a dev server) exited non-zero after the thread started. It sits in the narrative
 * where the action stopped, in the trail's failed-row grammar without the divider. It takes no focus and never
 * animates, and a dismissed marker renders nothing. Once no Turn runs it offers Fix with agent; while that
 * fix runs the note reads as the live Fixing row with Stop fix, and a finished fix adds its outcome row above.
 */
export function ActionStopNote({ message }: { readonly message: Message }) {
  const marker = message.actionStop;
  if (!marker || marker.dismissedAt !== null) return null;
  return <ActionStopBody message={message} marker={marker} />;
}

import { useEffect, useReducer, useRef, useState } from "react";
import { startTimeout } from "@mcode/shared/effect";
import { WS_CHANNELS } from "@mcode/contracts/ws/channels";
import type { WorkspaceMoveFrame, WorkspaceMoveStatusInput } from "@mcode/contracts/ws/workspace-move";
import { useConnectionStore } from "@/stores/connectionStore";
import { getTransport, pushEmitter } from "@/transport";
import { describeFieldRefusal, type NewProjectValues } from "./new-project-fields";
import { FORM_RUN, cancellableOperation, followedOperation, newProjectRunReducer, type NewProjectRun, type NewProjectRunAction } from "./new-project-run";

function subscribeToMoveFrames(onFrame: (frame: WorkspaceMoveFrame) => void): () => void {
  return pushEmitter.on("workspace.move.progress", (data) => {
    const parsed = WS_CHANNELS["workspace.move.progress"].safeParse(data);
    if (parsed.success) onFrame(parsed.data);
  });
}

const STATUS_READ_ATTEMPTS = 3;
const STATUS_READ_BACKOFF_MS = 500;

/**
 * Reads the operation's status, trying again after a failure. The read is the catch-up for a terminal frame that was
 * pushed before the subscription existed, so when every attempt fails the move may have ended with no frame to come.
 * Returns the cancel function for the effect's cleanup.
 */
function readStatusWithRetry(
  input: WorkspaceMoveStatusInput,
  onRead: (frame: WorkspaceMoveFrame | null) => void,
  onGaveUp: () => void,
): () => void {
  let cancelled = false;
  let cancelTimer: (() => void) | undefined;
  const attempt = (number: number) => {
    getTransport().readWorkspaceMoveStatus(input).then(
      (frame) => { if (!cancelled) onRead(frame); },
      () => {
        if (cancelled) return;
        if (number >= STATUS_READ_ATTEMPTS) onGaveUp();
        else cancelTimer = startTimeout(STATUS_READ_BACKOFF_MS * number, () => attempt(number + 1));
      },
    );
  };
  attempt(1);
  return () => {
    cancelled = true;
    cancelTimer?.();
  };
}

export interface NewProjectRunControls {
  readonly run: NewProjectRun;
  /**
   * Whether the look for an unfinished move has ended, with a move or without one. Until then the form must not send
   * a request: the server refuses it while that move runs, and the answer that says so would arrive late.
   */
  readonly lookedUp: boolean;
  /** Present after the lookup fails, while creation is still disabled. */
  readonly retryLookup: (() => void) | null;
  /** Asks the server to turn the folder into a project. Also what Try again runs. */
  readonly create: (values: NewProjectValues) => void;
  /** Leaves a failed attempt behind, for a user who picked another destination. */
  readonly reset: () => void;
  /**
   * Asks the server to stop the copy. Null once the server has answered for this operation, because it either
   * stopped the copy or can no longer stop it, and a second ask would change nothing.
   */
  readonly cancelCopy: (() => void) | null;
}

/**
 * A new-project move from the click to its end, for the thread the dialog is open on. The dialog opens on a
 * thread whose move already runs, so it first looks for one by thread id.
 *
 * Two reads of one operation can disagree about whether it finished: a frame the server pushed and the status the
 * client asked for. Each is listened for before the other is read, and the run keeps whichever has the higher
 * revision, so a move that ends between the two still shows its result. The same listen-then-read runs again after
 * a reconnect, because the terminal frame may have been pushed while the socket was down.
 */
export function useNewProjectRun(threadId: string): NewProjectRunControls {
  const [run, dispatch] = useReducer(newProjectRunReducer, FORM_RUN);

  const [lookup, setLookup] = useState<{ threadId: string; status: "ready" | "failed" } | null>(null);
  const [lookupAttempt, retry] = useReducer((attempt: number) => attempt + 1, 0);
  useEffect(() => readStatusWithRetry(
    { threadId },
    (frame) => {
      if (frame) dispatch({ type: "adopted", frame });
      setLookup({ threadId, status: "ready" });
    },
    () => setLookup({ threadId, status: "failed" }),
  ), [threadId, lookupAttempt]);

  const operationId = followedOperation(run);
  useEffect(() => {
    if (operationId === null) return;
    let heardFrame = false;
    const stop = subscribeToMoveFrames((frame) => {
      if (frame.operationId !== operationId) return;
      heardFrame = true;
      dispatch({ type: "frame", frame });
    });
    const catchUp = () => readStatusWithRetry(
      { operationId },
      (frame) => { if (frame) dispatch({ type: "frame", frame }); },
      // A frame that arrived shows the pushes work, so the move is still followed and the read is not needed.
      () => { if (!heardFrame) dispatch({ type: "result-unreadable", operationId }); },
    );
    let stopReading = catchUp();
    const stopReconnect = useConnectionStore.subscribe((next, previous) => {
      if (next.status !== "connected" || previous.status === "connected") return;
      // The move may have ended while this client could not receive frames.
      heardFrame = false;
      stopReading();
      stopReading = catchUp();
    });
    return () => {
      stopReconnect();
      stopReading();
      stop();
    };
  }, [operationId]);

  // A request that got no reply may still have started the move, so the thread is asked before anything is offered.
  // The server records a move only after it has prepared the paths, so a thread with no move yet may still be about
  // to get one from that request: nothing is known, and a second request could start a second move.
  const stopLostReplyRead = useRef<(() => void) | null>(null);
  useEffect(() => () => stopLostReplyRead.current?.(), []);
  const create = (values: NewProjectValues) => {
    stopLostReplyRead.current?.();
    dispatch({ type: "submitted", destination: values.name });
    void requestCreation(threadId, values).then((action) => {
      if (action !== null) return dispatch(action);
      stopLostReplyRead.current = readStatusWithRetry(
        { threadId },
        (frame) => dispatch(frame ? { type: "adopted", frame } : { type: "result-unreadable", operationId: null }),
        () => dispatch({ type: "result-unreadable", operationId: null }),
      );
    });
  };

  const cancelCopy = useCancelCopy(cancellableOperation(run));

  const lookupStatus = lookup?.threadId === threadId ? lookup.status : null;
  return {
    cancelCopy,
    run,
    lookedUp: lookupStatus === "ready",
    retryLookup: lookupStatus === "failed" ? () => { setLookup(null); retry(); } : null,
    create,
    reset: () => dispatch({ type: "reset" }),
  };
}

/**
 * The cancel of the copy on `operationId`, or null when there is nothing to cancel. Any answer ends the offer: a
 * cancelled copy ends as a failed result that arrives as a frame, and a refused cancel means the copy is past the
 * point where it can stop. A request that gets no answer leaves it, so the user can ask again.
 */
function useCancelCopy(operationId: string | null): (() => void) | null {
  const [answeredFor, setAnsweredFor] = useState<string | null>(null);
  const inFlight = useRef(false);
  if (operationId === null || answeredFor === operationId) return null;
  return () => {
    if (inFlight.current) return;
    inFlight.current = true;
    getTransport().cancelProjectMove({ operationId }).then(
      () => setAnsweredFor(operationId),
      () => undefined,
    ).finally(() => { inFlight.current = false; });
  };
}

/** The run's next step for the server's answer, or null when no answer came. */
async function requestCreation(threadId: string, values: NewProjectValues): Promise<NewProjectRunAction | null> {
  try {
    const result = await getTransport().createProjectFromFolder({ threadId, name: values.name, parentPath: values.location.trim() });
    if ("operationId" in result) return { type: "started", operationId: result.operationId };
    if (result.status === "busy") return { type: "refused", refusal: { kind: "busy", threadId: result.threadId, reason: result.reason } };
    const problem = describeFieldRefusal(result.error, values);
    return problem
      ? { type: "refused", refusal: { kind: "field", problem, values } }
      : { type: "failed", error: result.error, cause: result.cause };
  } catch {
    return null;
  }
}

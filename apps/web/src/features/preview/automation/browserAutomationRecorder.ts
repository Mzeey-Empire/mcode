import { BROWSER_AUTOMATION_CONTRACT_VERSION, BROWSER_AUTOMATION_MAX_RECORDING_BYTES, type BrowserAutomationHostDispatch, type BrowserAutomationResponse } from "@mcode/contracts/models/browser-automation";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { Effect, Exit, Scope } from "effect";
import type { PreviewAutomationBridge } from "@/transport/desktop-bridge";
import { browserAutomationRequestKey, browserAutomationTargetKey } from "./browserAutomationStore";
import { browserRequestDomWait, browserRequestWaitOwner, waitForBrowserRequest } from "./services/browserAutomationRequestWait";

const MAX_RECORDING_DURATION_MS = 10 * 60_000;
const RECORDING_TIMESLICE_MS = 250;
const SAFE_RECORDING_BYTES = Math.min(BROWSER_AUTOMATION_MAX_RECORDING_BYTES, 360 * 1_024);
type RecordingBridge = Pick<PreviewAutomationBridge, "getMediaSourceId" | "setRecordingCursor">;

async function acquireBeforeDeadline<T>(
  promise: Promise<T>,
  deadline: number,
  signal?: AbortSignal,
): Promise<{ ok: true; value: T } | { ok: false }> {
  const result = await waitForBrowserRequest<
    { ok: true; value: T } | { ok: false } | { rejected: unknown }
  >({
    signal, deadline, cancelled: { ok: false }, expired: { ok: false },
    acquire: (complete) => {
      let active = true;
      void promise.then(
        (value) => { if (active) complete({ ok: true, value }); },
        (error: unknown) => { if (active) complete({ rejected: error }); },
      );
      return () => { active = false; };
    },
  });
  if ("rejected" in result) throw result.rejected;
  return result;
}

interface RecordingSession {
  readonly id: string;
  readonly targetKey: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly recorder: MediaRecorder;
  readonly stream: MediaStream;
  readonly startedAt: number;
  readonly chunks: Blob[];
  retainedBytes: number;
  totalBytes: number;
  stopped: Promise<void>;
  release: () => void;
  error: string | null;
  accepted: boolean;
  /** Turns the in-page agent cursor off; tab capture cannot see the host overlay, so the page draws it. */
  readonly releaseCursor: () => void;
}

interface RecordingSessionWithResolver extends RecordingSession {
  readonly resolveStopped: () => void;
}

interface PendingRecordingAcquisition {
  readonly requestKey: string;
  readonly workspaceId: string;
  readonly threadId: string;
  cancelled: boolean;
  readonly signal?: AbortSignal;
}

type RecordingStartResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly response: BrowserAutomationResponse };

type RecordingMediaSource = Extract<
  Awaited<ReturnType<PreviewAutomationBridge["getMediaSourceId"]>>,
  { readonly ok: true }
>;

function failure(dispatch: BrowserAutomationHostDispatch, message: string): BrowserAutomationResponse {
  return {
    contractVersion: BROWSER_AUTOMATION_CONTRACT_VERSION,
    requestId: dispatch.request.requestId,
    sequence: dispatch.request.sequence,
    ok: false,
    error: { code: "RECORDING_NOT_ACTIVE", message, retryable: false },
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

/** Owns bounded MediaRecorder sessions for exact visible Browser targets. */
export class BrowserAutomationRecorder {
  private readonly sessions = new Map<string, RecordingSession>();
  private readonly pendingAcquisitions = new Map<string, PendingRecordingAcquisition>();
  private disposed = false;

  private clearPendingAcquisition(key: string, acquisition: PendingRecordingAcquisition): void {
    if (this.pendingAcquisitions.get(key) === acquisition) this.pendingAcquisitions.delete(key);
  }

  private acquisitionWasCancelled(acquisition: PendingRecordingAcquisition): boolean {
    return this.disposed || acquisition.cancelled || acquisition.signal?.aborted === true;
  }

  private stopStream(stream: MediaStream): void {
    for (const track of stream.getTracks()) track.stop();
  }

  private async acquireMediaSource(
    dispatch: BrowserAutomationHostDispatch,
    bridge: RecordingBridge,
    key: string,
    acquisition: PendingRecordingAcquisition,
  ): Promise<RecordingStartResult<RecordingMediaSource>> {
    try {
      const source = await acquireBeforeDeadline(bridge.getMediaSourceId({
        windowId: dispatch.target.windowId,
        threadId: dispatch.target.threadId,
        tabId: dispatch.target.tabId,
        targetGeneration: dispatch.target.targetGeneration,
      }), dispatch.request.deadline, acquisition.signal);
      if (!source.ok) {
        acquisition.cancelled = true;
        this.clearPendingAcquisition(key, acquisition);
        return { ok: false, response: failure(dispatch, "Browser capture source acquisition exceeded the request deadline") };
      }
      if (!source.value.ok || source.value.expiresAt <= Date.now()) {
        this.clearPendingAcquisition(key, acquisition);
        return { ok: false, response: failure(dispatch, "The browser tab capture source is unavailable or expired") };
      }
      if (this.acquisitionWasCancelled(acquisition)) {
        this.clearPendingAcquisition(key, acquisition);
        return { ok: false, response: failure(dispatch, "Browser recording was cancelled") };
      }
      return { ok: true, value: source.value };
    } catch {
      this.clearPendingAcquisition(key, acquisition);
      return { ok: false, response: failure(dispatch, "The browser tab capture source is unavailable") };
    }
  }

  private async acquireCaptureStream(
    dispatch: BrowserAutomationHostDispatch,
    source: RecordingMediaSource,
    key: string,
    acquisition: PendingRecordingAcquisition,
  ): Promise<RecordingStartResult<MediaStream>> {
    let streamPromise: Promise<MediaStream>;
    try {
      streamPromise = navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: "tab",
            chromeMediaSourceId: source.mediaSourceId,
          },
        } as MediaTrackConstraints,
      });
    } catch {
      this.clearPendingAcquisition(key, acquisition);
      return { ok: false, response: failure(dispatch, "The browser tab could not be captured") };
    }
    void streamPromise.then((lateStream) => {
      if (!this.acquisitionWasCancelled(acquisition)) return;
      this.stopStream(lateStream);
    }).catch(() => undefined);
    try {
      const stream = await acquireBeforeDeadline(
        streamPromise,
        Math.min(dispatch.request.deadline, source.expiresAt),
        acquisition.signal,
      );
      if (!stream.ok) {
        acquisition.cancelled = true;
        this.clearPendingAcquisition(key, acquisition);
        return { ok: false, response: failure(dispatch, "Browser tab capture exceeded the request deadline") };
      }
      return { ok: true, value: stream.value };
    } catch {
      this.clearPendingAcquisition(key, acquisition);
      return { ok: false, response: failure(dispatch, "The browser tab could not be captured") };
    }
  }

  private createRecorder(
    dispatch: BrowserAutomationHostDispatch,
    stream: MediaStream,
    key: string,
    acquisition: PendingRecordingAcquisition,
  ): RecordingStartResult<MediaRecorder> {
    if (typeof MediaRecorder.isTypeSupported === "function" && !MediaRecorder.isTypeSupported("video/webm")) {
      this.stopStream(stream);
      this.clearPendingAcquisition(key, acquisition);
      return { ok: false, response: failure(dispatch, "The browser recording encoder does not support WebM") };
    }
    try {
      return { ok: true, value: new MediaRecorder(stream, { mimeType: "video/webm" }) };
    } catch {
      this.stopStream(stream);
      this.clearPendingAcquisition(key, acquisition);
      return { ok: false, response: failure(dispatch, "The browser recording encoder is unavailable") };
    }
  }

  private createSession(
    dispatch: BrowserAutomationHostDispatch,
    bridge: RecordingBridge,
    key: string,
    recorder: MediaRecorder,
    stream: MediaStream,
  ): RecordingSessionWithResolver {
    const { threadId, tabId } = dispatch.target;
    let cursorReleased = false;
    let resolveStopped!: () => void;
    const stopped = new Promise<void>((resolve) => {
      resolveStopped = resolve;
    });
    return {
      id: crypto.randomUUID(),
      targetKey: key,
      workspaceId: dispatch.scope.workspaceId,
      threadId: dispatch.target.threadId,
      recorder,
      stream,
      startedAt: Date.now(),
      chunks: [],
      retainedBytes: 0,
      totalBytes: 0,
      stopped,
      release: () => {},
      error: null,
      accepted: false,
      releaseCursor: () => {
        if (cursorReleased) return;
        cursorReleased = true;
        void bridge.setRecordingCursor({ threadId, tabId, enabled: false }).catch(warnRecordingCursorFailure);
      },
      resolveStopped,
    };
  }

  private configureRecorder(
    session: RecordingSessionWithResolver,
    key: string,
    acquisition: PendingRecordingAcquisition,
  ): RecordingSessionWithResolver {
    const { recorder, stream } = session;
    recorder.ondataavailable = (event) => {
      session.totalBytes += event.data.size;
      if (session.retainedBytes + event.data.size > SAFE_RECORDING_BYTES) {
        if (recorder.state !== "inactive") recorder.stop();
        return;
      }
      session.chunks.push(event.data);
      session.retainedBytes += event.data.size;
    };
    recorder.onstop = () => {
      session.releaseCursor();
      this.stopStream(stream);
      this.clearPendingAcquisition(key, acquisition);
      session.resolveStopped();
    };
    recorder.onerror = () => {
      session.error = "The browser recording encoder failed";
      session.releaseCursor();
      if (recorder.state !== "inactive") recorder.stop();
      this.stopStream(stream);
      session.resolveStopped();
    };
    return session;
  }

  private async enableRecordingCursor(dispatch: BrowserAutomationHostDispatch, bridge: RecordingBridge): Promise<void> {
    try {
      const enabled = await bridge.setRecordingCursor({ threadId: dispatch.target.threadId, tabId: dispatch.target.tabId, enabled: true });
      if (!enabled) warnRecordingCursorFailure(new Error("The recorded tab is no longer the current target"));
    } catch (error) {
      warnRecordingCursorFailure(error);
    }
  }

  private startRecorder(
    dispatch: BrowserAutomationHostDispatch,
    session: RecordingSession,
    key: string,
    acquisition: PendingRecordingAcquisition,
  ): BrowserAutomationResponse | null {
    try {
      session.recorder.start(RECORDING_TIMESLICE_MS);
      return null;
    } catch {
      this.stopStream(session.stream);
      this.clearPendingAcquisition(key, acquisition);
      return failure(dispatch, "The browser recording encoder could not start");
    }
  }

  private recordingStartedResponse(
    dispatch: BrowserAutomationHostDispatch,
    session: RecordingSession,
  ): BrowserAutomationResponse {
    return {
      contractVersion: BROWSER_AUTOMATION_CONTRACT_VERSION,
      requestId: dispatch.request.requestId,
      sequence: dispatch.request.sequence,
      ok: true,
      result: {
        operation: "recordingStart",
        recordingId: session.id,
        startedAt: session.startedAt,
        controlEpoch: dispatch.request.expectedControlEpoch,
      },
    };
  }

  /** Start one target-scoped WebM recording from the desktop-issued media source. */
  async start(
    dispatch: BrowserAutomationHostDispatch,
    bridge: RecordingBridge,
    signal?: AbortSignal,
  ): Promise<BrowserAutomationResponse> {
    const key = browserAutomationTargetKey(dispatch.scope.workspaceId, dispatch.target.threadId, dispatch.target.tabId);
    const requestKey = browserAutomationRequestKey(dispatch.request.requestId, dispatch.request.sequence);
    const acquisition: PendingRecordingAcquisition = {
      requestKey,
      workspaceId: dispatch.scope.workspaceId,
      threadId: dispatch.target.threadId,
      cancelled: false,
      signal,
    };
    if (this.acquisitionWasCancelled(acquisition)) return failure(dispatch, "Browser recording was cancelled");
    if (this.sessions.has(key) || this.pendingAcquisitions.has(key)) {
      return failure(dispatch, "A recording is already active for this browser tab");
    }
    this.pendingAcquisitions.set(key, acquisition);
    const source = await this.acquireMediaSource(dispatch, bridge, key, acquisition);
    if (!source.ok) return source.response;
    const stream = await this.acquireCaptureStream(dispatch, source.value, key, acquisition);
    if (!stream.ok) return stream.response;
    if (this.acquisitionWasCancelled(acquisition)) {
      this.stopStream(stream.value);
      this.clearPendingAcquisition(key, acquisition);
      return failure(dispatch, "Browser recording was cancelled");
    }
    const recorder = this.createRecorder(dispatch, stream.value, key, acquisition);
    if (!recorder.ok) return recorder.response;
    const session = this.configureRecorder(this.createSession(dispatch, bridge, key, recorder.value, stream.value), key, acquisition);
    const startFailure = this.startRecorder(dispatch, session, key, acquisition);
    if (startFailure) return startFailure;
    this.sessions.set(key, session);
    this.ownSession(session, signal, dispatch);
    this.clearPendingAcquisition(key, acquisition);
    // Awaited so the agent's first point after recordingStart is already in the video.
    await this.enableRecordingCursor(dispatch, bridge);
    if (this.acquisitionWasCancelled(acquisition)) {
      session.release();
      return failure(dispatch, "Browser recording was cancelled");
    }
    session.accepted = true;
    return this.recordingStartedResponse(dispatch, session);
  }

  private ownSession(session: RecordingSessionWithResolver, signal: AbortSignal | undefined, dispatch: BrowserAutomationHostDispatch): void {
    const requestedDuration = dispatch.request.operation === "recordingStart"
      ? dispatch.request.args.maxDurationMs
      : MAX_RECORDING_DURATION_MS;
    const owner = browserRequestWaitOwner(signal);
    const scope = owner ? Scope.forkUnsafe(owner.targetScope()) : Scope.makeUnsafe();
    const runner = owner?.runner ?? { run: runBoundary, start: startBoundary };
    session.release = () => { runner.start(Scope.close(scope, Exit.void)); };
    if (owner) {
      runner.start(Effect.acquireRelease(Effect.succeed(session), (current) => Effect.sync(() => {
        // Only a successful recordingStart hands the recorder over to its target.
        if (!current.accepted) current.release();
      })).pipe(Effect.provideService(Scope.Scope, owner.scope)));
    }
    runner.start(Effect.acquireRelease(Effect.succeed(session), (current) => Effect.sync(() => {
      // A late old-target finalizer must never remove its replacement's recording.
      if (this.sessions.get(current.targetKey) === current) this.sessions.delete(current.targetKey);
      current.recorder.ondataavailable = null;
      current.recorder.onstop = null;
      current.recorder.onerror = null;
      if (current.recorder.state !== "inactive") current.recorder.stop();
      this.stopStream(current.stream);
      current.releaseCursor();
      current.chunks.length = 0;
      current.resolveStopped();
    })).pipe(Effect.provideService(Scope.Scope, scope)));
    runner.start(Effect.raceFirst(
      Effect.promise(() => session.stopped),
      (owner?.wait ?? browserRequestDomWait)(Math.min(requestedDuration, MAX_RECORDING_DURATION_MS)).pipe(Effect.andThen(Effect.sync(() => {
        if (session.recorder.state !== "inactive") session.recorder.stop();
      }))),
    ).pipe(Effect.forkIn(scope, { startImmediately: true })));
  }

  /** Report whether a thread owns an active or pending recording lease. */
  hasActiveThread(workspaceId: string, threadId: string): boolean {
    return [...this.sessions.values()].some((session) => session.workspaceId === workspaceId && session.threadId === threadId) ||
      [...this.pendingAcquisitions.values()].some((acquisition) => acquisition.workspaceId === workspaceId && acquisition.threadId === threadId);
  }

  /** Stop one exact recording and return a bounded base64 WebM result. */
  async stop(dispatch: BrowserAutomationHostDispatch, signal?: AbortSignal): Promise<BrowserAutomationResponse> {
    const key = browserAutomationTargetKey(dispatch.scope.workspaceId, dispatch.target.threadId, dispatch.target.tabId);
    const session = this.sessions.get(key);
    if (!session) return failure(dispatch, "No recording is active for this browser tab");
    if (session.recorder.state !== "inactive") session.recorder.stop();
    const stopped = await acquireBeforeDeadline(session.stopped, Date.now() + 1_000, signal);
    if (this.sessions.get(key) === session) this.sessions.delete(key);
    session.releaseCursor();
    if (!stopped.ok || signal?.aborted || session.error) {
      session.release();
      return failure(dispatch, session.error ?? "The browser recording encoder did not stop");
    }
    const retained = new Uint8Array(await new Blob(session.chunks, { type: "video/webm" }).arrayBuffer());
    const truncated = session.totalBytes > retained.byteLength;
    session.release();
    return {
      contractVersion: BROWSER_AUTOMATION_CONTRACT_VERSION,
      requestId: dispatch.request.requestId,
      sequence: dispatch.request.sequence,
      ok: true,
      result: {
        operation: "recordingStop",
        recordingId: session.id,
        mediaType: "video/webm",
        dataBase64: bytesToBase64(retained),
        durationMs: Math.min(Date.now() - session.startedAt, MAX_RECORDING_DURATION_MS),
        truncation: truncated
          ? { truncated: true, originalCount: session.totalBytes, reason: "byte-limit" }
          : { truncated: false, originalCount: retained.byteLength },
        controlEpoch: dispatch.request.expectedControlEpoch,
      },
    };
  }

  /** Cancel pending acquisition and release any active session for a request target. */
  cancel(dispatch: BrowserAutomationHostDispatch): void {
    const targetKey = browserAutomationTargetKey(dispatch.scope.workspaceId, dispatch.target.threadId, dispatch.target.tabId);
    const acquisition = this.pendingAcquisitions.get(targetKey);
    if (acquisition?.requestKey === browserAutomationRequestKey(
      dispatch.request.requestId,
      dispatch.request.sequence,
    )) acquisition.cancelled = true;
    this.disposeTarget(dispatch.scope.workspaceId, dispatch.target.threadId, dispatch.target.tabId);
  }

  /** Release recording resources for one exact Browser target. */
  disposeTarget(workspaceId: string, threadId: string, tabId: string): void {
    const key = browserAutomationTargetKey(workspaceId, threadId, tabId);
    const acquisition = this.pendingAcquisitions.get(key);
    if (acquisition) acquisition.cancelled = true;
    const session = this.sessions.get(key);
    if (!session) return;
    session.release();
  }

  /** Release every recorder, media track, timer, and pending acquisition. */
  dispose(): void {
    this.disposed = true;
    for (const session of this.sessions.values()) {
      this.disposeTarget(...(JSON.parse(session.targetKey) as [string, string, string]));
    }
    for (const acquisition of this.pendingAcquisitions.values()) acquisition.cancelled = true;
  }
}

// The mark is presentation only, so a recording without it is still a valid recording.
function warnRecordingCursorFailure(error: unknown): void {
  console.warn("Browser recording cursor could not be updated", error);
}

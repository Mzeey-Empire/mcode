import { BROWSER_AUTOMATION_CONTRACT_VERSION, type BrowserAutomationErrorCode, type BrowserAutomationHostDispatch, type BrowserAutomationOperation, type BrowserAutomationRequest, type BrowserAutomationResponse } from "@mcode/contracts/models/browser-automation";
import { useThreadStore } from "@/stores/threadStore";
import {
  browserAutomationRequestKey,
  browserAutomationTargetKey,
  isBrowserEffectOperation,
  useBrowserAutomationStore,
} from "./browserAutomationStore";
import { BrowserAutomationRecorder } from "./browserAutomationRecorder";
import { executeWebBrowserDispatch } from "./browserAutomationWebExecutor";
import { captureVisibleWebLocation, sanitizeWebLocation } from "./web-browser-automation/capture";
import { webIframeSelector } from "./browserAutomationHostNavigation";
import {
  getBrowserAutomationRuntimeOperations,
} from "./services/browserSessionDriver";
import {
  type ViewportApplyResult,
} from "./services/viewportCoordinator";
import {
  getOrCreateViewportCoordinator,
  waitForViewportLayout,
} from "./services/viewportCoordinatorFactory";
import type { PreviewAutomationBridge } from "@/transport/desktop-bridge";
import { waitForBrowserRequest } from "./services/browserAutomationRequestWait";

const viewportCoordinatorDispatches = new WeakMap<object, BrowserAutomationHostDispatch>();

/** Return whether a tab lifecycle request removes its target. */
export function requestRemovesBrowserTarget(dispatch: BrowserAutomationHostDispatch): boolean {
  return dispatch.request.operation === "tabs" &&
    (dispatch.request.args.action === "close" || dispatch.request.args.action === "finalize");
}

/** Create a typed browser automation failure response. */
export function failureResponse(
  request: BrowserAutomationRequest,
  code: BrowserAutomationErrorCode,
  message: string,
  appliedViewport?: { readonly width: number; readonly height: number },
): BrowserAutomationResponse {
  return {
    contractVersion: BROWSER_AUTOMATION_CONTRACT_VERSION,
    requestId: request.requestId,
    sequence: request.sequence,
    ok: false,
    error: {
      code,
      message,
      retryable: code !== "INVALID_REQUEST",
      ...(appliedViewport ? { appliedViewport } : {}),
      stage: code === "TAB_UNAVAILABLE" ? "allocation" : "effect",
      effect: code === "TAB_UNAVAILABLE" ? "unknown" : "none",
      recovery: code === "TAB_UNAVAILABLE" ? "reopen" : "manual",
      correlationId: globalThis.crypto.randomUUID(),
    },
  };
}

function handoffFailureResponse(request: BrowserAutomationRequest, message: string): BrowserAutomationResponse {
  return {
    contractVersion: BROWSER_AUTOMATION_CONTRACT_VERSION,
    requestId: request.requestId,
    sequence: request.sequence,
    ok: false,
    error: {
      code: "TAB_UNAVAILABLE",
      message,
      retryable: true,
      stage: "effect",
      effect: "preserved",
      recovery: "inspect",
      correlationId: globalThis.crypto.randomUUID(),
    },
  };
}

function releasedHandoffTab(response: BrowserAutomationResponse): { readonly tabId: string } | null {
  if (!response.ok || response.result.operation !== "tabs" || response.result.action !== "finalize") return null;
  return response.result.tabs.find(
    (tab) => tab.disposition === "handoff" && tab.ownership === "released",
  ) ?? null;
}

function agentControllerForHandoff(dispatch: BrowserAutomationHostDispatch, tabId: string) {
  return useBrowserAutomationStore.getState().controllers.get(browserAutomationTargetKey(
    dispatch.scope.workspaceId,
    dispatch.target.threadId,
    tabId,
  ));
}

function hasCurrentHandoffController(
  dispatch: BrowserAutomationHostDispatch,
  controller: ReturnType<typeof agentControllerForHandoff>,
): boolean {
  return controller?.controller === "agent" &&
    controller.controlEpoch === dispatch.request.expectedControlEpoch &&
    controller.providerSessionId === dispatch.request.providerSessionId;
}

async function releaseDesktopHandoff(
  bridge: PreviewAutomationBridge,
  dispatch: BrowserAutomationHostDispatch,
  tabId: string,
  controlEpoch: number,
  providerSessionId: string,
): Promise<boolean> {
  try {
    return await bridge.releaseAgentControl({
      threadId: dispatch.target.threadId,
      tabId,
      controlEpoch,
      providerSessionId,
    });
  } catch {
    return false;
  }
}

function releaseWebHandoff(
  dispatch: BrowserAutomationHostDispatch,
  tabId: string,
  controlEpoch: number,
): void {
  useBrowserAutomationStore.getState().setControllerForTarget(
    dispatch.scope.workspaceId,
    dispatch.target.threadId,
    tabId,
    { tabId, controller: "none", controlEpoch },
  );
}

/** Release agent control after a successful browser handoff. */
export async function releaseHandedOffBrowserControl(
  dispatch: BrowserAutomationHostDispatch,
  response: BrowserAutomationResponse,
): Promise<BrowserAutomationResponse> {
  const handoff = releasedHandoffTab(response);
  if (!handoff) return response;
  const controller = agentControllerForHandoff(dispatch, handoff.tabId);
  if (controller?.controller !== "agent") return response;
  if (!hasCurrentHandoffController(dispatch, controller)) {
    return handoffFailureResponse(dispatch.request, "Browser control changed before handoff completed");
  }
  const bridge = window.desktopBridge?.preview?.automation;
  if (!bridge) {
    releaseWebHandoff(dispatch, handoff.tabId, controller.controlEpoch);
    return response;
  }
  const released = await releaseDesktopHandoff(
    bridge,
    dispatch,
    handoff.tabId,
    controller.controlEpoch,
    dispatch.request.providerSessionId,
  );
  return released ? response : handoffFailureResponse(dispatch.request, "Browser handoff could not release agent control");
}

function recordingAvailable(): boolean {
  const mediaRecorder = globalThis.MediaRecorder;
  return typeof mediaRecorder === "function" &&
    (typeof mediaRecorder.isTypeSupported !== "function" || mediaRecorder.isTypeSupported("video/webm")) &&
    typeof navigator.mediaDevices?.getUserMedia === "function";
}

function viewportFailureCode(status: ViewportApplyResult["status"]): BrowserAutomationErrorCode {
  if (status === "stale") return "STALE_TARGET_GENERATION";
  if (status === "superseded") return "OPERATION_CANCELLED";
  return "INTERNAL_ERROR";
}

function resizeResponse(dispatch: BrowserAutomationHostDispatch, result: ViewportApplyResult): BrowserAutomationResponse {
  if (result.status !== "applied" && result.status !== "clamped") {
    return failureResponse(
      dispatch.request,
      viewportFailureCode(result.status),
      result.error ?? `Browser viewport resize ${result.status}`,
      result.applied,
    );
  }
  return {
    contractVersion: BROWSER_AUTOMATION_CONTRACT_VERSION,
    requestId: dispatch.request.requestId,
    sequence: dispatch.request.sequence,
    ok: true,
    result: {
      operation: "resize",
      width: result.applied.width,
      height: result.applied.height,
      controlEpoch: dispatch.request.expectedControlEpoch,
    },
  };
}

/** Restore the agent viewport after a completed act request. */
export async function completeViewportControlRun(
  dispatch: BrowserAutomationHostDispatch,
  response: BrowserAutomationResponse,
  signal?: AbortSignal,
): Promise<BrowserAutomationResponse> {
  if (!isCompletedAgentAct(dispatch, response)) return response;
  const coordinator = useBrowserAutomationStore.getState().viewportCoordinators.get(
    browserAutomationTargetKey(dispatch.scope.workspaceId, dispatch.target.threadId, dispatch.target.tabId),
  );
  if (!coordinator?.snapshot().agentActive) return response;
  const result = await waitForBrowserRequest<ViewportApplyResult | null | "deadline">({
    signal,
    deadline: dispatch.request.deadline,
    cancelled: null,
    expired: "deadline",
    acquire: (complete) => {
      void coordinator.completeAgent({ targetGeneration: dispatch.target.targetGeneration, signal }).then(complete);
      return () => {};
    },
  });
  if (result === "deadline") return failureResponse(dispatch.request, "DEADLINE_EXCEEDED", "Browser viewport restore timed out");
  useBrowserAutomationStore.getState().setViewportState(
    dispatch.scope.workspaceId,
    dispatch.target.threadId,
    dispatch.target.tabId,
    coordinator.snapshot(),
    coordinator,
  );
  if (!result || result.status === "applied" || result.status === "clamped") return response;
  return failureResponse(
    dispatch.request,
    viewportFailureCode(result.status),
    result.error ?? `Browser viewport restore ${result.status}`,
    result.applied,
  );
}

function isCompletedAgentAct(
  dispatch: BrowserAutomationHostDispatch,
  response: BrowserAutomationResponse,
): boolean {
  return response.ok && dispatch.request.operation === "act" &&
    response.result.operation === "act" && response.result.outcome === "completed";
}

/** Interrupt the viewport work for a browser dispatch. */
export function interruptViewportCoordinator(dispatch: BrowserAutomationHostDispatch): void {
  const coordinator = useBrowserAutomationStore.getState().viewportCoordinators.get(
    browserAutomationTargetKey(dispatch.scope.workspaceId, dispatch.target.threadId, dispatch.target.tabId),
  );
  if (!coordinator) return;
  coordinator.interrupt();
  useBrowserAutomationStore.getState().setViewportState(
    dispatch.scope.workspaceId,
    dispatch.target.threadId,
    dispatch.target.tabId,
    coordinator.snapshot(),
    coordinator,
  );
}

function ensureViewportCoordinator(dispatch: BrowserAutomationHostDispatch): ReturnType<typeof getOrCreateViewportCoordinator> {
  const key = browserAutomationTargetKey(dispatch.scope.workspaceId, dispatch.target.threadId, dispatch.target.tabId);
  const state = useBrowserAutomationStore.getState();
  let coordinator = state.viewportCoordinators.get(key);
  coordinator = getOrCreateViewportCoordinator({
    existing: coordinator,
    target: dispatch.target,
    initial: state.viewportStateByTarget.get(key)?.confirmed ?? state.viewportByTarget.get(key),
    mode: state.viewportStateByTarget.get(key)?.mode,
    presentation: state.viewportStateByTarget.get(key)?.presentation,
    targetGeneration: dispatch.target.targetGeneration,
    surface: {
      setViewport: (size, operation, current) => useBrowserAutomationStore.getState().applyViewportIfCurrent(dispatch.scope.workspaceId, dispatch.target.threadId, dispatch.target.tabId, current, operation.targetGeneration, size),
      resetViewport: (operation, current) => useBrowserAutomationStore.getState().resetViewportIfCurrent(dispatch.scope.workspaceId, dispatch.target.threadId, dispatch.target.tabId, current, operation.targetGeneration),
      readViewport: () => useBrowserAutomationStore.getState().viewportByTarget.get(key) ?? null,
      waitForLayout: (request) => waitForViewportLayout(2, 250, request),
      isCurrent: (operation, current) => {
        const latest = useBrowserAutomationStore.getState();
        return latest.viewportCoordinators.get(key) === current && latest.liveTargets.get(key)?.revision === operation.targetGeneration;
      },
    },
    readConfirmed: () => useBrowserAutomationStore.getState().viewportStateByTarget.get(key)?.confirmed ?? useBrowserAutomationStore.getState().viewportByTarget.get(key) ?? null,
    operationId: (_operation, sequence) => {
      const currentDispatch = viewportCoordinatorDispatches.get(coordinator!) ?? dispatch;
      return browserAutomationRequestKey(currentDispatch.request.requestId, currentDispatch.request.sequence + sequence);
    },
    onStateChange: (nextState, current) => useBrowserAutomationStore.getState().setViewportState(dispatch.scope.workspaceId, dispatch.target.threadId, dispatch.target.tabId, nextState, current),
    onCreated: (created) => useBrowserAutomationStore.getState().setViewportCoordinator(dispatch.scope.workspaceId, dispatch.target.threadId, dispatch.target.tabId, created),
  });
  viewportCoordinatorDispatches.set(coordinator, dispatch);
  return coordinator;
}

function bindViewportCoordinatorDispatch(dispatch: BrowserAutomationHostDispatch): void {
  const coordinator = useBrowserAutomationStore.getState().viewportCoordinators.get(
    browserAutomationTargetKey(dispatch.scope.workspaceId, dispatch.target.threadId, dispatch.target.tabId),
  );
  if (coordinator) viewportCoordinatorDispatches.set(coordinator, dispatch);
}

function projectsWebAgentControl(dispatch: BrowserAutomationHostDispatch): boolean {
  if (window.desktopBridge?.preview?.automation) return false;
  return isBrowserEffectOperation(dispatch.request.operation) &&
    useThreadStore.getState().runningThreadIds.has(dispatch.target.threadId);
}

/** Project web agent control before the browser operation begins. */
export function projectAgentControl(dispatch: BrowserAutomationHostDispatch): void {
  if (!projectsWebAgentControl(dispatch)) return;
  const operation = dispatch.request.operation;
  const held = useBrowserAutomationStore.getState().controllers.get(browserAutomationTargetKey(
    dispatch.scope.workspaceId,
    dispatch.target.threadId,
    dispatch.target.tabId,
  ));
  if (held?.controller === "human") return;
  useBrowserAutomationStore.getState().setControllerForTarget(
    dispatch.scope.workspaceId,
    dispatch.target.threadId,
    dispatch.target.tabId,
    {
      tabId: dispatch.target.tabId,
      controller: "agent",
      controlEpoch: held?.controlEpoch ?? dispatch.request.expectedControlEpoch,
      providerSessionId: dispatch.request.providerSessionId,
      ...(!["inspect", "act", "tabs"].includes(operation) ? { operation } : {}),
    },
  );
}

function mountedWebIframe(dispatch: BrowserAutomationHostDispatch): HTMLIFrameElement | null {
  return document.querySelector<HTMLIFrameElement>(webIframeSelector(dispatch.scope.workspaceId, dispatch.target.threadId, dispatch.target.tabId));
}

async function requestViewportResize(dispatch: BrowserAutomationHostDispatch, signal: AbortSignal): Promise<BrowserAutomationResponse> {
  const coordinator = ensureViewportCoordinator(dispatch);
  const result = await coordinator.requestAgentResize(dispatch.request.args, {
    operationId: browserAutomationRequestKey(dispatch.request.requestId, dispatch.request.sequence),
    targetGeneration: dispatch.target.targetGeneration,
    signal,
  });
  if (signal.aborted) return failureResponse(dispatch.request, "OPERATION_CANCELLED", "Browser viewport resize cancelled");
  useBrowserAutomationStore.getState().setViewportState(dispatch.scope.workspaceId, dispatch.target.threadId, dispatch.target.tabId, coordinator.snapshot(), coordinator);
  return resizeResponse(dispatch, result);
}

function visibleWebStatusResponse(
  dispatch: BrowserAutomationHostDispatch,
  response: BrowserAutomationResponse,
  operations: readonly BrowserAutomationOperation[],
): BrowserAutomationResponse {
  if (!response.ok || response.result.operation !== "status") return response;
  const iframe = mountedWebIframe(dispatch);
  if (!iframe) return { ...response, result: { ...response.result, url: sanitizeWebLocation(response.result.url), capabilities: [...operations] } };
  try {
    const frameUrl = iframe.src ? new URL(iframe.src, window.location.href) : null;
    if (frameUrl && frameUrl.origin !== window.location.origin) return failureResponse(dispatch.request, "CROSS_ORIGIN", "Visible preview is cross-origin");
  } catch {
    return failureResponse(dispatch.request, "CROSS_ORIGIN", "Visible preview is cross-origin");
  }
  const location = captureVisibleWebLocation(iframe);
  if (!location.ok) return failureResponse(dispatch.request, location.code, "Visible preview is cross-origin");
  return { ...response, result: { ...response.result, url: location.value, capabilities: [...operations] } };
}

async function executeWebRuntimeDispatch(
  dispatch: BrowserAutomationHostDispatch,
  signal: AbortSignal,
  operations: readonly BrowserAutomationOperation[],
): Promise<BrowserAutomationResponse> {
  const response = await executeWebBrowserDispatch(dispatch, signal);
  return dispatch.request.operation === "status" ? visibleWebStatusResponse(dispatch, response, operations) : response;
}

function isRendererOwnedOperation(operation: BrowserAutomationHostDispatch["request"]["operation"]): boolean {
  return operation === "resize" || operation === "recordingStart" || operation === "recordingStop";
}

async function executeRendererOwnedOperation(
  recorder: BrowserAutomationRecorder,
  dispatch: BrowserAutomationHostDispatch,
  bridge: PreviewAutomationBridge,
  signal: AbortSignal,
): Promise<BrowserAutomationResponse> {
  if (dispatch.request.operation === "resize") return requestViewportResize(dispatch, signal);
  if (dispatch.request.operation === "recordingStart") return recorder.start(dispatch, bridge, signal);
  return recorder.stop(dispatch, signal);
}

async function executeRendererOperation(
  recorder: BrowserAutomationRecorder,
  dispatch: BrowserAutomationHostDispatch,
  bridge: PreviewAutomationBridge,
  signal: AbortSignal,
): Promise<BrowserAutomationResponse> {
  const lease = await bridge.beginRendererOperation(dispatch);
  if (!lease.ok) return lease.response;
  let response: BrowserAutomationResponse;
  try {
    response = dispatch.request.operation === "resize" && signal.aborted
      ? failureResponse(dispatch.request, "OPERATION_CANCELLED", "Browser operation cancelled")
      : await executeRendererOwnedOperation(recorder, dispatch, bridge, signal);
  } catch (cause) {
    response = failureResponse(dispatch.request, "INTERNAL_ERROR", cause instanceof Error ? cause.message : "Renderer browser operation failed");
  }
  await bridge.finishRendererOperation({ leaseId: lease.leaseId, succeeded: response.ok });
  return response;
}

/** Execute a browser dispatch through the active runtime adapter. */
export async function executeBrowserDispatch(
  bridge: PreviewAutomationBridge | undefined,
  recorder: BrowserAutomationRecorder,
  dispatch: BrowserAutomationHostDispatch,
  signal: AbortSignal,
  runtimeOperations?: readonly BrowserAutomationOperation[],
): Promise<BrowserAutomationResponse> {
  bindViewportCoordinatorDispatch(dispatch);
  const operations = runtimeOperations ?? getBrowserAutomationRuntimeOperations(
    bridge ? "electron" : "web",
    { recordingAvailable: bridge ? recordingAvailable() : false },
  );
  if (dispatch.request.operation === "resize") {
    const result = await waitForBrowserRequest<BrowserAutomationResponse | { readonly cause: unknown }>({
      signal,
      deadline: dispatch.request.deadline,
      cancelled: failureResponse(dispatch.request, "OPERATION_CANCELLED", "Browser viewport resize cancelled"),
      expired: failureResponse(dispatch.request, "DEADLINE_EXCEEDED", "Browser viewport resize timed out"),
      acquire: (complete) => {
        const operation = bridge
          ? executeRendererOperation(recorder, dispatch, bridge, signal)
          : requestViewportResize(dispatch, signal);
        void operation.then(complete, (cause: unknown) => complete({ cause }));
        return () => {};
      },
    });
    if ("cause" in result) throw result.cause;
    return result;
  }
  if (!bridge) return executeWebRuntimeDispatch(dispatch, signal, operations);
  if (isRendererOwnedOperation(dispatch.request.operation)) return executeRendererOperation(recorder, dispatch, bridge, signal);
  const response = await bridge.execute(dispatch);
  if (!response.ok || response.result.operation !== "status") return response;
  return { ...response, result: { ...response.result, capabilities: [...operations] } };
}

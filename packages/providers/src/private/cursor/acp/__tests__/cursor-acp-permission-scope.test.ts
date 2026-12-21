import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { Exit, Scope } from "effect";
import { expect, it, vi } from "vitest";
import { CursorAcpClientBridge } from "../cursor-acp-client-bridge.js";

it.each([false, true])("session closure cancels permission and removes its registration (already closed: %s)", async (alreadyClosed) => {
  const scope = Scope.makeUnsafe();
  const published = vi.fn();
  const resolved = vi.fn();
  const requested = vi.fn();
  const bridge = new CursorAcpClientBridge({
    effect: { runner: { run: runBoundary, start: startBoundary }, sessionScope: () => scope },
    settings: { get: () => { throw new Error("Permission resolution does not read settings"); } },
    publishEvent: published,
    publishNativeTurnDiff: vi.fn(),
    emitPlanCaptured: vi.fn(),
    emitApprovalRequest: requested,
    emitApprovalResolved: resolved,
  });
  if (alreadyClosed) await runBoundary(Scope.close(scope, Exit.void));
  const permission = bridge.requestPermission({
    permissionMode: "default", threadId: "thread", mcodeSessionId: "session",
    connection: { signal: new AbortController().signal }, child: { exitCode: null },
  }, {
    sessionId: "native-session",
    toolCall: { toolCallId: "tool", title: "Bash", kind: "execute", rawInput: { command: "echo ok" } },
    options: [{ kind: "allow_once", name: "Run once", optionId: "once" }],
  }, published);
  if (!alreadyClosed) {
    expect(bridge.listPendingApprovals().map((request) => request.threadId)).toEqual(["thread"]);
    await runBoundary(Scope.close(scope, Exit.void));
  }
  await expect(permission).resolves.toEqual({ outcome: { outcome: "cancelled" } });
  expect(bridge.listPendingApprovals()).toEqual([]);
  expect(resolved.mock.calls.map(([event]) => event.outcome)).toEqual(alreadyClosed ? [] : [{ status: "cancelled", reason: "session_stopped" }]);
  expect(published.mock.calls.map(([event]) => event.type)).toEqual(alreadyClosed ? [] : ["approvalDecided"]);
  await runBoundary(Scope.close(scope, Exit.void));
  expect(resolved).toHaveBeenCalledTimes(alreadyClosed ? 0 : 1);
});

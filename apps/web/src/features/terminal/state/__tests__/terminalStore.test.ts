import { mockTransport } from "@/__tests__/mocks/transport";
import { describe, it, expect, vi, beforeEach } from "vitest";

const terminalPause = vi.mocked(mockTransport.terminalData.pause);
const terminalResume = vi.mocked(mockTransport.terminalData.resume);

vi.mock("@/transport", () => ({
  getTransport: () => mockTransport,
}));

beforeEach(() => {
  vi.mocked(mockTransport.terminalData.pause).mockReset().mockResolvedValue(undefined);
  vi.mocked(mockTransport.terminalData.resume).mockReset().mockResolvedValue(undefined);
});

// Import AFTER vi.mock — vitest hoists vi.mock to the top automatically,
// so the store sees the mocked transport when the module initializes.
import { useTerminalStore } from "../terminalStore";

describe("terminalStore pause/resume wiring", () => {
  it.each(["snapshot", "creation"])("retains an early restart over an older exited record from %s", (source) => {
    const store = useTerminalStore.getState();
    store.recordTerminalRestart("early", 2);
    store.recordTerminalExit("early", { code: 7, signal: null, reason: "natural" }, 1);
    const record = { runSeq: 1, state: "exited" as const, exitCode: 7 };
    if (source === "snapshot") {
      store.reconcileActiveSessions([{ ptyId: "early", threadId: "thread", ...record }]);
    } else {
      store.addTerminal("thread", "early", "pwsh", record);
    }
    expect(useTerminalStore.getState().terminals.thread[0]).toMatchObject({
      runSeq: 2, state: "running", exit: undefined, exitCode: undefined,
    });
  });

  it.each([1, 2])("applies an early exit only to its own run when snapshot run %i arrives", (runSeq) => {
    const store = useTerminalStore.getState();
    store.recordTerminalExit("early", { code: 7, signal: null, reason: "natural" }, 1);
    store.reconcileActiveSessions([{ ptyId: "early", threadId: "thread", runSeq, state: "running" }]);
    expect(useTerminalStore.getState().terminals.thread[0]).toMatchObject(runSeq === 1
      ? { runSeq: 1, state: "exited", exitCode: 7 }
      : { runSeq: 2, state: "running", exitCode: undefined });
  });

  it("applies an early exit when creation supplies the terminal record", () => {
    const store = useTerminalStore.getState();
    store.recordTerminalExit("early", { code: 7, signal: null, reason: "natural" }, 1);
    store.addTerminal("thread", "early", "pwsh", { runSeq: 1, state: "running" });
    expect(useTerminalStore.getState().terminals.thread[0]).toMatchObject({ runSeq: 1, state: "exited", exitCode: 7 });
  });

  it("keeps an early exit across an older snapshot that omits its terminal", () => {
    const store = useTerminalStore.getState();
    store.recordTerminalExit("early", { code: 7, signal: null, reason: "natural" }, 1);
    store.reconcileActiveSessions([]);
    store.addTerminal("thread", "early", "pwsh", { runSeq: 1, state: "running" });
    expect(useTerminalStore.getState().terminals.thread[0]).toMatchObject({ runSeq: 1, state: "exited", exitCode: 7 });
  });

  it("forgets an early exit when its terminal is explicitly removed", () => {
    const store = useTerminalStore.getState();
    store.recordTerminalExit("early", { code: 7, signal: null, reason: "natural" }, 1);
    store.removeTerminal("early");
    store.addTerminal("thread", "early", "pwsh", { runSeq: 1, state: "running" });
    expect(useTerminalStore.getState().terminals.thread[0]).toMatchObject({ runSeq: 1, state: "running", exitCode: undefined });
  });

  it("evicts the oldest pending exit after 256 terminals", () => {
    const store = useTerminalStore.getState();
    for (let index = 0; index < 257; index++) {
      store.recordTerminalExit(`early-${index}`, { code: 7, signal: null, reason: "natural" }, 1);
    }
    store.addTerminal("thread", "early-0", "pwsh", { runSeq: 1, state: "running" });
    store.addTerminal("thread", "early-1", "pwsh", { runSeq: 1, state: "running" });
    expect(useTerminalStore.getState().terminals.thread.map(({ id, state, exitCode }) => ({ id, state, exitCode }))).toEqual([
      { id: "early-0", state: "running", exitCode: undefined },
      { id: "early-1", state: "exited", exitCode: 7 },
    ]);
    expect(Object.keys(useTerminalStore.getState().pendingLifecycleByPty)).toHaveLength(255);
  });

  it("keeps an exit when an equal running snapshot arrives later", () => {
    const store = useTerminalStore.getState();
    store.reconcileActiveSessions([{ ptyId: "ordered", threadId: "thread", runSeq: 1, state: "running" }]);
    store.recordTerminalExit("ordered", { code: 7, signal: null, reason: "natural" }, 1);
    store.reconcileActiveSessions([{ ptyId: "ordered", threadId: "thread", runSeq: 1, state: "running" }]);
    expect(useTerminalStore.getState().terminals.thread[0]).toMatchObject({ runSeq: 1, state: "exited", exitCode: 7 });
  });

  it("ignores snapshots and exits from before a restart", () => {
    const store = useTerminalStore.getState();
    store.reconcileActiveSessions([{ ptyId: "ordered", threadId: "thread", runSeq: 1, state: "running" }]);
    store.recordTerminalExit("ordered", { code: 7, signal: null, reason: "natural" }, 1);
    store.recordTerminalRestart("ordered", 2);
    store.reconcileActiveSessions([{ ptyId: "ordered", threadId: "thread", runSeq: 1, state: "exited" }]);
    store.recordTerminalExit("ordered", { code: 9, signal: null, reason: "natural" }, 1);
    expect(useTerminalStore.getState().terminals.thread[0]).toMatchObject({ runSeq: 2, state: "running", exit: undefined });
  });

  it("applies the first data socket exit after an earlier snapshot", () => {
    const store = useTerminalStore.getState();
    store.reconcileActiveSessions([{ ptyId: "ordered", threadId: "thread", runSeq: 1, state: "running" }]);
    store.recordTerminalExit("ordered", { code: 3, signal: null, reason: "natural" }, 1);
    expect(useTerminalStore.getState().terminals.thread[0]).toMatchObject({ runSeq: 1, state: "exited", exitCode: 3 });
  });
  beforeEach(() => {
    terminalPause.mockClear();
    terminalResume.mockClear();
    useTerminalStore.setState({
      hasHydrated: false,
      terminals: {},
      activeTerminalByScope: {},
      ptyToThread: {},
      terminalSearchByPty: {},
      pendingLifecycleByPty: {},
      splitMode: false,
    });
  });

  it("hydrates each scope in creation order with shell names and exit metadata", () => {
    useTerminalStore.getState().reconcileActiveSessions([
      { ptyId: "second", threadId: "thread", shell: "bash", state: "running", kind: "action", cwd: "/repo", createdAt: "2026-10-08T12:01:00.000Z" },
      { ptyId: "other", threadId: "workspace", shell: "zsh", state: "pending", createdAt: "2026-10-08T12:02:00.000Z" },
      { ptyId: "first", threadId: "thread", shell: "pwsh", state: "exited", exitCode: 7, kind: "shell", cwd: "/repo", createdAt: "2026-10-08T12:00:00.000Z" },
    ]);
    const state = useTerminalStore.getState();
    expect(state.terminals.thread.map(({ id, label, state, exitCode, cwd, createdAt, kind }) =>
      ({ id, label, state, exitCode, cwd, createdAt, kind }))).toEqual([
      { id: "first", label: "pwsh", state: "exited", exitCode: 7, kind: "shell", cwd: "/repo", createdAt: "2026-10-08T12:00:00.000Z" },
      { id: "second", label: "bash", state: "running", exitCode: undefined, kind: "action", cwd: "/repo", createdAt: "2026-10-08T12:01:00.000Z" },
    ]);
    expect(state.terminals.workspace.map(({ id, label, state }) => [id, label, state])).toEqual([["other", "zsh", "pending"]]);
    expect(state.activeTerminalByScope.thread).toBe("first");
    expect(state.hasHydrated).toBe(true);
  });

  it("counts pending, running, and exited records at the cap and replaces Retry in place", () => {
    const store = useTerminalStore.getState();
    store.reconcileActiveSessions([
      { ptyId: "1", threadId: "thread", shell: "pwsh", state: "pending" },
      ...["2", "3", "4", "5", "6", "7", "8"].map((ptyId) => ({ ptyId, threadId: "thread", shell: "pwsh" })),
    ]);
    store.recordTerminalExit("2", { code: 3, signal: null, reason: "natural" });
    store.addTerminal("thread", "9", "pwsh");
    expect(useTerminalStore.getState().terminals.thread.map((terminal) => terminal.id)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8"]);
    expect(useTerminalStore.getState().terminals.thread[1].exitCode).toBe(3);
    store.replaceTerminal("2", { ptyId: "replacement", threadId: "thread", shell: "bash", state: "running" });
    expect(useTerminalStore.getState().terminals.thread.map((terminal) => terminal.id)).toEqual(["1", "replacement", "3", "4", "5", "6", "7", "8"]);
    expect(useTerminalStore.getState().ptyToThread["2"]).toBeUndefined();
    expect(useTerminalStore.getState().activeTerminalByScope.thread).toBe("replacement");
    store.removeTerminal("1");
    store.addTerminal("thread", "9", "pwsh");
    expect(useTerminalStore.getState().terminals.thread.map((terminal) => terminal.id)).toEqual(["replacement", "3", "4", "5", "6", "7", "8", "9"]);
  });

  it("keeps the exit code when the shell exits before create responds", () => {
    useTerminalStore.getState().addTerminal("thread", "fast-exit", "pwsh", { state: "exited", exitCode: 7 });
    expect(useTerminalStore.getState().terminals.thread[0]).toMatchObject({
      id: "fast-exit", state: "exited", exitCode: 7,
      exit: { code: 7, signal: null, reason: "natural" },
    });
  });

  it("pauses the shell a new one replaces and leaves resume to the mounted view", () => {
    const store = useTerminalStore.getState();
    store.addTerminal("thread-1", "pty-a");
    store.addTerminal("thread-1", "pty-b");
    expect(terminalPause).toHaveBeenCalledOnce();
    expect(terminalPause).toHaveBeenCalledWith("pty-a");
    expect(terminalResume).not.toHaveBeenCalled();
  });

  it("pauses the prior selection without resuming before reattach", () => {
    const store = useTerminalStore.getState();
    store.addTerminal("thread-1", "pty-a");
    store.addTerminal("thread-1", "pty-b");
    terminalPause.mockClear();

    store.setActiveTerminal("thread-1", "pty-a");

    expect(terminalPause).toHaveBeenCalledWith("pty-b");
    expect(terminalResume).not.toHaveBeenCalled();
  });

  it("does not pause the terminal it is asked to keep showing", () => {
    const store = useTerminalStore.getState();
    store.addTerminal("thread-1", "pty-a");
    terminalPause.mockClear();

    store.setActiveTerminal("thread-1", "pty-a");

    expect(terminalPause).not.toHaveBeenCalled();
  });

  it("pauses the shell an action record replaces, because the record mounts in the same pooled view", () => {
    const store = useTerminalStore.getState();
    store.addTerminal("thread-1", "shell", "pwsh");
    store.addTerminal("thread-1", "action", "pwsh", { kind: "action", actionId: "build" });

    expect(terminalPause).toHaveBeenCalledWith("shell");
    expect(useTerminalStore.getState().activeTerminalByScope["thread-1"]).toBe("action");
  });

  it("adds a background record without taking the active tab or pausing the one on screen", () => {
    const store = useTerminalStore.getState();
    store.addTerminal("thread-1", "shell", "pwsh");
    store.addTerminal("thread-1", "action", "pwsh", { kind: "action", actionId: "build" }, false);

    expect(terminalPause).not.toHaveBeenCalled();
    expect(useTerminalStore.getState().activeTerminalByScope["thread-1"]).toBe("shell");
    expect(useTerminalStore.getState().terminals["thread-1"]?.map((terminal) => terminal.id)).toEqual(["shell", "action"]);
  });

  it("reconciles stale client PTYs when the restarted server reports none", () => {
    const store = useTerminalStore.getState();
    store.addTerminal("thread-1", "stale-pty");

    store.reconcileActiveSessions([]);

    expect(useTerminalStore.getState().terminals["thread-1"]).toBeUndefined();
    expect(useTerminalStore.getState().ptyToThread["stale-pty"]).toBeUndefined();
  });

  it("restores server-only PTYs and removes client-only PTYs on reconnect", () => {
    const store = useTerminalStore.getState();
    store.addTerminal("thread-1", "client-only");

    store.reconcileActiveSessions([
      { ptyId: "server-pty", threadId: "thread-2" },
    ]);

    const next = useTerminalStore.getState();
    expect(next.terminals["thread-1"]).toBeUndefined();
    expect(next.terminals["thread-2"]?.map((terminal) => terminal.id)).toEqual([
      "server-pty",
    ]);
    expect(next.activeTerminalByScope["thread-2"]).toBe("server-pty");
  });

  it("keeps search state per PTY and removes it with the PTY", () => {
    const store = useTerminalStore.getState();
    store.addTerminal("thread-1", "pty-a");
    store.addTerminal("thread-1", "pty-b");

    store.openTerminalSearch("pty-a");
    store.setTerminalSearchQuery("pty-a", "alpha");
    store.setTerminalSearchOptions("pty-a", {
      caseSensitive: true,
      wholeWord: true,
      regex: true,
    });
    store.setTerminalSearchResult("pty-a", 2, 5);

    store.openTerminalSearch("pty-b");
    store.setTerminalSearchQuery("pty-b", "beta");

    expect(useTerminalStore.getState().terminalSearchByPty).toMatchObject({
      "pty-a": {
        query: "alpha",
        options: { caseSensitive: true, wholeWord: true, regex: true },
        resultIndex: 2,
        resultCount: 5,
      },
      "pty-b": { query: "beta" },
    });

    store.removeTerminal("pty-a");
    expect(useTerminalStore.getState().terminalSearchByPty["pty-a"]).toBeUndefined();
    expect(useTerminalStore.getState().terminalSearchByPty["pty-b"]?.query).toBe("beta");
  });

  it("removes search state for PTYs omitted by reconnect reconciliation", () => {
    const store = useTerminalStore.getState();
    store.addTerminal("thread-1", "pty-stale");
    store.openTerminalSearch("pty-stale");
    store.setTerminalSearchQuery("pty-stale", "stale");

    store.reconcileActiveSessions([]);

    expect(useTerminalStore.getState().terminalSearchByPty["pty-stale"]).toBeUndefined();
  });

  it("retains an exited terminal until the user explicitly closes it", () => {
    const store = useTerminalStore.getState();
    store.addTerminal("thread-1", "pty-exited");

    store.recordTerminalExit("pty-exited", {
      code: 7,
      signal: null,
      reason: "natural",
    });

    expect(useTerminalStore.getState().terminals["thread-1"]).toEqual([
      expect.objectContaining({
        id: "pty-exited",
        state: "exited",
        exit: { code: 7, signal: null, reason: "natural" },
      }),
    ]);
    store.removeTerminal("pty-exited");
    expect(useTerminalStore.getState().terminals["thread-1"]).toBeUndefined();
  });
});

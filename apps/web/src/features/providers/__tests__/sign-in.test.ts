// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderAuth } from "@mcode/contracts/providers/provider-status";
import { mockTransport } from "@/__tests__/mocks/transport";
import { useTerminalStore } from "@/features/terminal";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useToastStore } from "@/stores/toastStore";
import { useProviderStatusStore } from "@/stores/providerStatusStore";
import { closeSignInTerminal, signInToProvider, signInToSignedOutProvider } from "../sign-in";
import { TerminalDataSocket, type TerminalDataWebSocket } from "@/features/terminal/adapters/terminal-data-socket";
import { onPtyInputRejected } from "@/features/terminal/adapters/pty-data-registry";

vi.mock("@/transport", () => ({ getTransport: () => mockTransport }));

const ARGV = ["devin", "auth", "login"] as const;

class SignInSocket implements TerminalDataWebSocket {
  readyState: TerminalDataWebSocket["readyState"] = 1;
  binaryType: BinaryType = "arraybuffer";
  onopen: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  readonly writes: string[] = [];
  send(raw: string): void {
    this.writes.push(raw);
  }
  close(): void {}
}

beforeEach(() => {
  vi.mocked(mockTransport.terminalCreate).mockReset().mockResolvedValue({ ptyId: "pty-home-1", shell: "pwsh" });
  vi.mocked(mockTransport.terminalData.writeConfirmed).mockReset().mockResolvedValue(true);
  vi.mocked(mockTransport.terminalKill).mockReset().mockResolvedValue(undefined);
  vi.mocked(mockTransport.listProviderStatus).mockClear();
  useWorkspaceStore.setState({ activeWorkspaceId: null, activeThreadId: null, threads: [], workspaces: [] });
  useTerminalStore.setState({ terminals: {}, ptyToThread: {}, activeTerminalByScope: {} });
  useToastStore.setState({ toasts: [] });
});

afterEach(() => {
  useTerminalStore.setState({ terminals: {}, ptyToThread: {}, activeTerminalByScope: {} });
});

describe("signInToSignedOutProvider", () => {
  afterEach(() => {
    useProviderStatusStore.setState({ statuses: [] });
  });

  function seedClaude(auth: ProviderAuth) {
    useProviderStatusStore.setState({ statuses: [{
      providerId: "claude", auth, cli: null, rateLimit: null, newModels: [], checkedAt: "2026-10-11T12:00:00.000Z",
    }] });
  }

  it("types the signed-out provider's own sign-in command", async () => {
    seedClaude({ state: "signed_out", signIn: { kind: "terminal", argv: ["claude", "/login"] } });
    useTerminalStore.getState().addTerminal("home", "pty-home-live", "pwsh", { state: "running" });

    signInToSignedOutProvider("claude");

    await vi.waitFor(() => expect(mockTransport.terminalData.writeConfirmed).toHaveBeenCalledWith("pty-home-live", "claude /login\r"));
  });

  it("does nothing once the provider is no longer signed out", () => {
    seedClaude({ state: "signed_in" });

    signInToSignedOutProvider("claude");
    signInToSignedOutProvider("codex");

    expect(mockTransport.terminalCreate).not.toHaveBeenCalled();
    expect(mockTransport.terminalData.writeConfirmed).not.toHaveBeenCalled();
  });
});

describe("signInToProvider", () => {
  it("shows a late worker rejection before any terminal view mounts", async () => {
    const socket = new SignInSocket();
    const data = new TerminalDataSocket({ resolveUrl: () => Promise.resolve("ws://fixture.invalid"), connect: () => socket });
    vi.mocked(mockTransport.terminalData.writeConfirmed).mockImplementation((ptyId, input) => data.writeConfirmed(ptyId, input));
    useTerminalStore.getState().addTerminal("home", "pty-home-live", "pwsh", { state: "running" });
    try {
      data.connect();
      await vi.waitFor(() => expect(socket.onmessage).not.toBeNull());
      socket.onopen?.(new Event("open"));
      signInToProvider(ARGV);
      expect(useToastStore.getState().toasts).toEqual([]);
      const write = socket.writes.map((raw) => JSON.parse(raw)).find((frame) => frame.t === "write");
      socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ t: "inputRejected", ptyId: "pty-home-live", id: write?.id }) }));
      await vi.waitFor(() => expect(useToastStore.getState().toasts.map(({ title }) => title)).toEqual(["Sign-in command wasn't sent"]));
    } finally {
      data.dispose();
    }
  });
  it("shows a retry notice when the data socket drops the command before the view mounts", async () => {
    const data = new TerminalDataSocket({ resolveUrl: () => new Promise<string>(() => {}) });
    vi.mocked(mockTransport.terminalData.writeConfirmed).mockImplementation((ptyId, input) => data.writeConfirmed(ptyId, input));
    try {
      signInToProvider(ARGV);
      await vi.waitFor(() => expect(useToastStore.getState().toasts).toContainEqual(
        expect.objectContaining({ kind: "failed", title: "Sign-in command wasn't sent", meta: "Terminal connection is unavailable. Retry sign-in once it reconnects." }),
      ));
      expect(useTerminalStore.getState().terminals.home?.map(({ id }) => id)).toEqual(["pty-home-1"]);
    } finally {
      data.dispose();
      vi.mocked(mockTransport.terminalData.writeConfirmed).mockReset().mockResolvedValue(true);
    }
  });

  it("preserves the mounted view's rejection notices after a sign-in attempt", async () => {
    const data = new TerminalDataSocket({ resolveUrl: () => new Promise<string>(() => {}) });
    vi.mocked(mockTransport.terminalData.writeConfirmed).mockImplementation((ptyId, input) => data.writeConfirmed(ptyId, input));
    useTerminalStore.getState().addTerminal("home", "pty-home-live", "pwsh", { state: "running" });
    let notices = 0;
    const unsubscribe = onPtyInputRejected("pty-home-live", () => { notices += 1; });
    try {
      signInToProvider(ARGV);
      data.write("pty-home-live", "later input");
      expect(notices).toBe(2);
      await vi.waitFor(() => expect(useToastStore.getState().toasts.map(({ title }) => title)).toEqual(["Sign-in command wasn't sent"]));
    } finally {
      unsubscribe();
      data.dispose();
    }
  });

  it("opens a home-scope terminal with no project and types the login command", async () => {
    signInToProvider(ARGV);

    await vi.waitFor(() => expect(mockTransport.terminalData.writeConfirmed).toHaveBeenCalledWith("pty-home-1", "devin auth login\r"));
    expect(mockTransport.terminalCreate).toHaveBeenCalledWith("home");
    expect(useTerminalStore.getState().terminals.home?.map(({ id }) => id)).toEqual(["pty-home-1"]);
    expect(useTerminalStore.getState().activeTerminalByScope.home).toBe("pty-home-1");
  });

  it("starts one shell when clicked again while the first is still being created", async () => {
    signInToProvider(ARGV);
    signInToProvider(ARGV);

    await vi.waitFor(() => expect(mockTransport.terminalData.writeConfirmed).toHaveBeenCalledTimes(1));
    expect(mockTransport.terminalCreate).toHaveBeenCalledTimes(1);
    expect(useTerminalStore.getState().terminals.home).toHaveLength(1);
  });

  it("types into the live home terminal instead of starting another shell", async () => {
    useTerminalStore.getState().addTerminal("home", "pty-home-live", "pwsh", { state: "running" });

    signInToProvider(["codex", "login"]);

    await vi.waitFor(() => expect(mockTransport.terminalData.writeConfirmed).toHaveBeenCalledWith("pty-home-live", "codex login\r"));
    expect(mockTransport.terminalCreate).not.toHaveBeenCalled();
  });
});

describe("closeSignInTerminal", () => {
  it("kills the home terminal, removes it, and re-checks provider status", async () => {
    useTerminalStore.getState().addTerminal("home", "pty-home-1", "pwsh", { state: "running" });

    await closeSignInTerminal();

    expect(mockTransport.terminalKill).toHaveBeenCalledWith("pty-home-1");
    expect(useTerminalStore.getState().terminals.home).toBeUndefined();
    expect(mockTransport.listProviderStatus).toHaveBeenCalledWith(true);
  });

  it("keeps the record and shows a failure when the kill fails", async () => {
    useTerminalStore.getState().addTerminal("home", "pty-home-1", "pwsh", { state: "running" });
    vi.mocked(mockTransport.terminalKill).mockRejectedValue(new Error("PTY host is unhealthy"));

    await closeSignInTerminal();

    expect(useTerminalStore.getState().terminals.home?.map(({ id }) => id)).toEqual(["pty-home-1"]);
    expect(useToastStore.getState().toasts).toContainEqual(
      expect.objectContaining({ kind: "failed", title: "Couldn't close terminal", meta: "PTY host is unhealthy" }),
    );
  });
});

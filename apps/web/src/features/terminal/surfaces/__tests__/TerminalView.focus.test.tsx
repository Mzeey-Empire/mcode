import { mockTransport } from "@/__tests__/mocks/transport";
import { render, screen, within, waitFor } from "@testing-library/react";
import { act, StrictMode } from "react";
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import { useSettingsStore } from "@/stores/settingsStore";
import { clearKeybindings, loadKeybindings } from "@/lib/keybinding-manager";
import { useTerminalStore } from "@/features/terminal/state/terminalStore";
import { useProjectActionStore } from "@/features/projects/environment/state/project-action-store";
import {
  emitPtyData,
  emitPtyExit,
  emitPtyReconnectGap,
  onPtyData,
  onPtyExit,
  onPtyReconnectGap,
} from "@/features/terminal/adapters/pty-data-registry";
import { dropRemountAnchor } from "../terminalRemountScroll";
import type { Terminal as XTerminal } from "@xterm/xterm";
import type { SerializeAddon as XSerializeAddon } from "@xterm/addon-serialize";
import { TerminalDataSocket } from "../../adapters/terminal-data-socket";
import { TerminalDataClientFrameSchema } from "@mcode/contracts/ws/terminal-data-channel";
import type { TerminalCheckpoint } from "../../adapters/terminal-client";
import { TERMINAL_DATA_TAG } from "@mcode/contracts/ws/terminal-legacy-binary";
import { TerminalDataPlane } from "../../../../../../server/src/features/terminal/io/terminal-data-plane";

// jsdom doesn't implement ResizeObserver; TerminalView instantiates one in
// its mount effect. A no-op stub is enough — fit is exercised via the
// visibility effects, not the observer.
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as typeof ResizeObserver;
}

// Shared xterm term instance observable from the tests. write() invokes its
// completion callback synchronously so the follow-the-tail scrollToBottom (which
// runs in a trailing write callback) is exercised.
type TerminalLink = {
  readonly text: string;
  readonly range: {
    readonly start: { readonly x: number; readonly y: number };
    readonly end: { readonly x: number; readonly y: number };
  };
  readonly activate: () => void;
};

type TerminalLinkProvider = {
  readonly provideLinks: (
    line: number,
    callback: (links: TerminalLink[] | undefined) => void,
  ) => void;
};

type BufferCell = {
  readonly getChars: () => string;
  readonly getWidth: () => number;
};

type BufferLine = {
  readonly translateToString: (trimRight?: boolean) => string;
  readonly length: number;
  readonly getCell: (column: number) => BufferCell | undefined;
};

let activeLine: BufferLine | undefined;
let linkProvider: TerminalLinkProvider | undefined;
const bufferActive = {
  viewportY: 42,
  length: 100,
  getLine: vi.fn(() => activeLine),
};

let onDataListener: ((data: string) => void) | null = null;
let onSelectionListener: (() => void) | null = null;
let serializedScreen = "serialized-screen";
let realTerminal: XTerminal | undefined;
let realSerializeAddon: XSerializeAddon | undefined;
let lastTerminalOptions: Record<string, unknown> | undefined;
type RestoreResult =
  | { mode: "delta"; replayThrough?: number }
  | { mode: "checkpoint"; checkpoint: string; checkpointThrough: number; replayThrough?: number }
  | { mode: "reset"; discardThrough: number };

const term = {
  options: { scrollback: 0, disableStdin: false } as Record<string, unknown>,
  element: { style: {} },
  buffer: { active: bufferActive },
  cols: 80,
  rows: 24,
  loadAddon: vi.fn(),
  open: vi.fn(),
  attachCustomKeyEventHandler: vi.fn(),
  registerLinkProvider: vi.fn((provider: TerminalLinkProvider) => {
    linkProvider = provider;
    return { dispose: vi.fn() };
  }),
  getSelection: vi.fn(() => ""),
  hasSelection: vi.fn(() => false),
  onData: vi.fn((listener: (data: string) => void) => {
    onDataListener = listener;
    return { dispose: vi.fn() };
  }),
  onScroll: vi.fn(() => ({ dispose: vi.fn() })),
  onSelectionChange: vi.fn((listener: () => void) => {
    onSelectionListener = listener;
    return { dispose: vi.fn() };
  }),
  write: vi.fn((_data: string | Uint8Array, cb?: () => void) => cb?.()),
  paste: vi.fn(),
  clear: vi.fn(),
  refresh: vi.fn(),
  focus: vi.fn(),
  scrollToLine: vi.fn(),
  scrollToBottom: vi.fn(),
  dispose: vi.fn(),
};

const transport = {
  terminalCreate: vi.mocked(mockTransport.terminalCreate),
  terminalKill: vi.mocked(mockTransport.terminalKill),
  dataWrite: vi.mocked(mockTransport.terminalData.write),
  terminalResize: vi.mocked(mockTransport.terminalResize),
  dataPause: vi.mocked(mockTransport.terminalData.pause),
  dataResume: vi.mocked(mockTransport.terminalData.resume),
  terminalSubscribe: vi.mocked(mockTransport.terminalSubscribe),
  terminalDetachForSwitch: vi.mocked(mockTransport.terminalDetachForSwitch),
  dataReattach: vi.mocked(mockTransport.terminalData.reattach),
  dataCheckpoint: vi.mocked(mockTransport.terminalData.checkpoint),
  ptySetLastSeq: vi.mocked(mockTransport.ptySetLastSeq),
  ptyDeleteLastSeq: vi.mocked(mockTransport.ptyDeleteLastSeq),
  listOpenInApps: vi.mocked(mockTransport.listOpenInApps),
  openIn: vi.mocked(mockTransport.openIn),
  terminalDiagnostics: vi.mocked(mockTransport.terminalDiagnostics),
};

vi.mock("@xterm/xterm", () => {
  class Terminal {
    constructor(options: Record<string, unknown>) {
      if (realTerminal) return realTerminal;
      lastTerminalOptions = options;
      Object.assign(term.options, options);
      return term as unknown as Terminal;
    }
  }
  return { Terminal };
});

vi.mock("@xterm/addon-fit", () => {
  class FitAddon {
    activate() {}
    dispose() {}
    fit = vi.fn(() => realTerminal?.resize(80, 24));
    proposeDimensions = vi.fn(() => ({ cols: 80, rows: 24 }));
  }
  return { FitAddon };
});

vi.mock("@xterm/addon-serialize", () => ({
  SerializeAddon: class {
    constructor() {
      if (realSerializeAddon) return realSerializeAddon;
    }
    serialize() { return serializedScreen; }
  },
}));

vi.mock("@/transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/transport")>();
  return {
    ...actual,
    getTransport: () => mockTransport,
  };
});

beforeEach(() => {
  vi.mocked(mockTransport.terminalCreate).mockReset().mockImplementation(() => Promise.resolve({ ptyId: "pty-replacement", shell: "pwsh" }));
  vi.mocked(mockTransport.terminalKill).mockReset().mockImplementation(() => Promise.resolve());
  vi.mocked(mockTransport.terminalData.write).mockReset().mockImplementation(() => Promise.resolve());
  vi.mocked(mockTransport.terminalResize).mockReset().mockImplementation(() => Promise.resolve());
  vi.mocked(mockTransport.terminalData.pause).mockReset().mockImplementation(() => Promise.resolve());
  vi.mocked(mockTransport.terminalData.resume).mockReset().mockImplementation(() => Promise.resolve());
  vi.mocked(mockTransport.terminalSubscribe).mockReset().mockImplementation((ptyId: string, subscription: {
    onData?: (event: { ptyId: string; payload: Uint8Array; seq: number }) => void;
    onExit?: (event: {
      seq: number;
      runSeq: number;
      ptyId: string;
      code: number;
      state: "exited" | "failed";
      exit: { code: number | null; signal: number | null; reason: "natural" };
    }) => void;
    onReconnectGap?: () => void;
  }) => {
    const unsubs = [
      subscription.onData ? onPtyData(ptyId, subscription.onData) : undefined,
      subscription.onExit
        ? onPtyExit(ptyId, (detail) => subscription.onExit?.({
          seq: detail.seq,
          ptyId: detail.ptyId,
          runSeq: detail.runSeq,
          code: detail.code,
          state: "exited",
          exit: { code: detail.code, signal: null, reason: "natural" },
        }))
        : undefined,
      subscription.onReconnectGap ? onPtyReconnectGap(ptyId, subscription.onReconnectGap) : undefined,
    ].filter((unsubscribe): unsubscribe is () => void => Boolean(unsubscribe));
    return () => unsubs.forEach((unsubscribe) => unsubscribe());
  });
  vi.mocked(mockTransport.terminalDetachForSwitch).mockReset().mockImplementation(async (
    ptyId: string,
    checkpoint?: Promise<TerminalCheckpoint | undefined>,
  ) => {
    const state = checkpoint ? await checkpoint : undefined;
    if (state) {
      await transport.dataCheckpoint(ptyId, state.seq, state.data, state.size);
    }
  });
  vi.mocked(mockTransport.terminalData.reattach).mockReset().mockImplementation(() =>
    Promise.resolve({ mode: "delta" }));
  vi.mocked(mockTransport.terminalData.checkpoint).mockReset().mockImplementation((_ptyId: string, _seq: number, _data: string) =>
    Promise.resolve({ accepted: true }));
  vi.mocked(mockTransport.ptySetLastSeq).mockReset();
  vi.mocked(mockTransport.ptyDeleteLastSeq).mockReset();
  vi.mocked(mockTransport.listOpenInApps).mockReset().mockImplementation(() => Promise.resolve([{
    id: "code",
    label: "VS Code",
    kind: "editor" as const,
    iconKey: "code",
    detected: true,
  }]));
  vi.mocked(mockTransport.openIn).mockReset().mockImplementation(() => Promise.resolve());
});

import { TERMINAL_THEME_TOKENS } from "../terminalTheme";
import { TerminalView } from "../TerminalView";

/** Flushes init's dynamic imports and the reattach microtask chain. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function retainTerminal(
  ptyId: string,
  threadId = "thread-1",
  state: "exited" | "failed" = "exited",
): void {
  useTerminalStore.setState({
    terminals: {
      [threadId]: [{
        id: ptyId,
        threadId,
        label: "Terminal 1",
        state,
        exit: { code: 1, signal: null, reason: "natural" },
      }],
    },
    activeTerminalByScope: { [threadId]: ptyId },
    ptyToThread: { [ptyId]: threadId },
  });
}

function makeLine(text: string): BufferLine {
  const cells = Array.from(text).flatMap((chars) => {
    const width = chars === "界" ? 2 : 1;
    return [
      { getChars: () => chars, getWidth: () => width },
      ...(width === 2 ? [{ getChars: () => "", getWidth: () => 0 }] : []),
    ];
  });
  return {
    translateToString: () => text,
    length: cells.length,
    getCell: (column) => cells[column],
  };
}

describe("TerminalView lifecycle (ADR-0010)", () => {
  beforeEach(() => {
    document.documentElement.style.setProperty("--page", "oklch(95.5% 0.005 260)");
    document.documentElement.style.setProperty("--ink", "oklch(19% 0.005 260)");
    for (const token of Object.values(TERMINAL_THEME_TOKENS.light)) {
      if (token !== "--page" && token !== "--ink") document.documentElement.style.setProperty(token, "oklch(50% 0.1 260)");
    }
    bufferActive.viewportY = 42;
    bufferActive.length = 100;
    term.options.disableStdin = false;
    vi.clearAllMocks();
    onDataListener = null;
    onSelectionListener = null;
    activeLine = undefined;
    linkProvider = undefined;
    lastTerminalOptions = undefined;
    serializedScreen = "serialized-screen";
    realTerminal = undefined;
    realSerializeAddon = undefined;
    Object.assign(term.options, { scrollback: 0, disableStdin: false });
    useSettingsStore.setState({ settings: getDefaultSettings(), loaded: true });
    term.write.mockImplementation((_data: string | Uint8Array, cb?: () => void) => cb?.());
    // clearAllMocks resets call history but keeps implementations.
    transport.dataReattach.mockResolvedValue({ mode: "delta" });
    // The remount-scroll anchor store is module-global; React Testing Library's
    // per-test unmount captures one, so clear it for deterministic mounts.
    for (const id of [
      "pty-1",
      "pty-2",
      "pty-a",
      "pty-b",
      "pty-batch",
      "pty-cold",
      "pty-exit",
      "pty-warm",
      "pty-gap",
      "pty-replace",
      "pty-legacy",
      "pty-diagnostics",
      "pty-links",
    ]) {
      dropRemountAnchor(id);
    }
    useTerminalStore.setState({
      terminals: {},
      activeTerminalByScope: {},
      ptyToThread: {},
      terminalSearchByPty: {},
    });
  });

  it("mounts xterm in the fit host inside the render surface", async () => {
    const { container } = render(
      <TerminalView ptyId="pty-1" visible={true} threadActive={true} />,
    );
    await settle();

    const renderSurface = container.querySelector(
      '[data-testid="terminal-render-content"]',
    );
    const fitHost = renderSurface?.firstElementChild;

    expect(fitHost?.parentElement).toBe(renderSurface);
    expect(term.open).toHaveBeenCalledWith(fitHost);
  });

  it("applies Terminal preferences to xterm and live selection and paste boundaries", async () => {
    const defaults = getDefaultSettings();
    const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    useSettingsStore.setState({
      settings: {
        ...defaults,
        terminal: {
          ...defaults.terminal,
          presentation: {
            ...defaults.terminal.presentation,
            fontFamily: "Test Sans",
            fontSize: "xl",
            lineHeight: "relaxed",
            cursorStyle: "bar",
            cursorBlink: true,
            ligatures: true,
          },
          behavior: {
            ...defaults.terminal.behavior,
            scrollback: 2500,
            copyOnSelect: true,
            confirmMultilinePaste: true,
          },
          accessibility: { screenReaderMode: "on" },
        },
      },
      loaded: true,
    });

    const { container } = render(
      <TerminalView ptyId="pty-1" visible={true} threadActive={true} />,
    );
    await settle();

    expect(lastTerminalOptions).toMatchObject({
      theme: {
        background: "oklch(95.5% 0.005 260)",
        foreground: "oklch(19% 0.005 260)",
        cursor: "oklch(19% 0.005 260)",
      },
      scrollback: 2500,
      fontFamily: "Test Sans",
      fontSize: 19,
      lineHeight: 1.4,
      cursorStyle: "bar",
      cursorBlink: true,
      screenReaderMode: true,
    });

    term.getSelection.mockReturnValue("selected");
    act(() => onSelectionListener?.());
    expect(clipboard.writeText).toHaveBeenCalledWith("selected");

    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: { getData: () => "one\ntwo" },
    });
    const pasteBoundary = container.querySelector<HTMLElement>(
      '[data-testid="terminal-render-content"] > div',
    );
    expect(pasteBoundary).not.toBeNull();
    act(() => pasteBoundary?.dispatchEvent(pasteEvent));
    expect(confirm).toHaveBeenCalledWith("Paste multiple lines into the terminal?");
    expect(term.paste).toHaveBeenCalledWith("one\ntwo");

    const current = useSettingsStore.getState().settings.terminal;
    act(() => {
      useSettingsStore.getState()._applyTerminalPreferences({
        presentation: {
          ...current.presentation,
          fontFamily: "Live Sans",
          fontSize: "xs",
          lineHeight: "compact",
          cursorStyle: "underline",
          cursorBlink: false,
          ligatures: false,
        },
        behavior: { ...current.behavior, scrollback: 100 },
        accessibility: { screenReaderMode: "off" },
      });
    });
    await settle();
    expect(term.options).toMatchObject({
      scrollback: 100,
      fontFamily: "Live Sans",
      fontSize: 11,
      lineHeight: 1.1,
      cursorStyle: "underline",
      cursorBlink: false,
      screenReaderMode: false,
    });

    const applyScreenReaderMode = (screenReaderMode: "off" | "auto" | "on") => {
      const next = useSettingsStore.getState().settings.terminal;
      useSettingsStore.getState()._applyTerminalPreferences({
        presentation: next.presentation,
        behavior: next.behavior,
        accessibility: { screenReaderMode },
      });
    };
    act(() => applyScreenReaderMode("auto"));
    await settle();
    expect(term.options.screenReaderMode).toBe(false);
    act(() => applyScreenReaderMode("on"));
    await settle();
    expect(term.options.screenReaderMode).toBe(true);

    Object.defineProperty(navigator, "clipboard", { configurable: true, value: originalClipboard });
    confirm.mockRestore();
  });

  // Regression guard: term.focus() must NOT fire when the window/tab regains
  // visibility. The user may be typing in the composer when the app returns to
  // the foreground — stealing focus into xterm would contradict the Ctrl+J
  // composer behaviour.
  it("does not call term.focus() on document visibilitychange", async () => {
    await act(async () => {
      render(<TerminalView ptyId="pty-1" visible={true} threadActive={true} />);
    });
    await settle();

    const focusCallsBefore = term.focus.mock.calls.length;
    term.refresh.mockClear();

    await act(async () => {
      Object.defineProperty(document, "visibilityState", {
        value: "visible",
        configurable: true,
      });
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    });

    expect(term.focus.mock.calls.length).toBe(focusCallsBefore);
    // Repaint still happens so half-painted output recovers.
    expect(term.refresh).toHaveBeenCalled();
  });

  // Reopening the panel with Ctrl+J reveals the warm view; typing must reach the shell without a click.
  it("focuses a warm terminal again when it is shown after being hidden", async () => {
    const { rerender } = render(<TerminalView ptyId="pty-warm" visible={true} threadActive={true} />);
    await settle();
    rerender(<TerminalView ptyId="pty-warm" visible={false} threadActive={false} />);
    await settle();
    term.focus.mockClear();

    rerender(<TerminalView ptyId="pty-warm" visible={true} threadActive={true} />);

    await vi.waitFor(() => expect(term.focus).toHaveBeenCalled());
  });

  // xterm consumes keys it turns into shell input; the Terminal toggle must reach the app so Ctrl+J also closes it.
  it("leaves the Terminal toggle key to the app and other control keys to the shell", async () => {
    loadKeybindings([{ key: "mod+j", command: "terminal.toggle" }]);
    render(<TerminalView ptyId="pty-1" visible={true} threadActive={true} />);
    await settle();
    const handler = term.attachCustomKeyEventHandler.mock.calls[0]?.[0] as (event: KeyboardEvent) => boolean;
    const ctrl = (key: string) => new KeyboardEvent("keydown", { key, ctrlKey: true });

    expect(handler(ctrl("j"))).toBe(false);
    expect(handler(ctrl("r"))).toBe(true);

    loadKeybindings([{ key: "mod+j", command: "terminal.toggle" }], [{ key: "mod+shift+t", command: "terminal.toggle" }]);
    expect(handler(ctrl("j"))).toBe(true);
    clearKeybindings();
  });

  // #748: a freshly mounted view replays the full retained scrollback window.
  it("reattaches at the latest output (lastSeq -1) on mount", async () => {
    await act(async () => {
      render(<TerminalView ptyId="pty-1" visible={true} threadActive={true} />);
    });
    await settle();

    expect(transport.dataReattach).toHaveBeenCalledWith("pty-1", -1, true);
  });

  it("refits a running terminal after a delayed checkpoint replay even when panel geometry is unchanged", async () => {
    const { Terminal } = await vi.importActual<typeof import("@xterm/xterm")>("@xterm/xterm");
    const { SerializeAddon } = await vi.importActual<typeof import("@xterm/addon-serialize")>("@xterm/addon-serialize");
    const terminal = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    vi.spyOn(terminal, "open").mockImplementation(() => {});
    vi.spyOn(terminal, "focus").mockImplementation(() => {});
    vi.spyOn(terminal, "refresh").mockImplementation(() => {});
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(480);
    realTerminal = terminal;
    realSerializeAddon = new SerializeAddon();
    let finishReattach: (value: Awaited<ReturnType<typeof mockTransport.terminalData.reattach>>) => void = () => {};
    transport.dataReattach.mockReturnValueOnce(new Promise((resolve) => { finishReattach = resolve; }));
    const resize = vi.mocked(mockTransport.terminalData.resize);
    resize.mockClear();
    const view = render(<TerminalView ptyId="pty-1" visible={true} threadActive={true} />);
    await settle();
    await waitFor(() => expect(resize).toHaveBeenLastCalledWith("pty-1", 80, 24));
    const initialResizeCount = resize.mock.calls.length;
    const parsedSizes: Array<{ cols: number; rows: number }> = [];
    const write = terminal.write.bind(terminal);
    vi.spyOn(terminal, "write").mockImplementation((data, callback) => {
      parsedSizes.push({ cols: terminal.cols, rows: terminal.rows });
      write(data, callback);
    });
    await act(async () => {
      finishReattach({ mode: "checkpoint", checkpoint: "restored prompt", checkpointThrough: 3, size: { cols: 43, rows: 12 } });
    });
    expect(parsedSizes[0]).toEqual({ cols: 43, rows: 12 });
    await waitFor(() => {
      expect({ cols: terminal.cols, rows: terminal.rows }).toEqual({ cols: 80, rows: 24 });
      expect(resize.mock.calls.length).toBe(initialResizeCount + 1);
      expect(resize).toHaveBeenLastCalledWith("pty-1", 80, 24);
    });
    view.unmount();
  });

  it("restores an exited terminal checkpoint at its original size without corrupting buffer text", async () => {
    const { Terminal } = await vi.importActual<typeof import("@xterm/xterm")>("@xterm/xterm");
    const { SerializeAddon } = await vi.importActual<typeof import("@xterm/addon-serialize")>("@xterm/addon-serialize");
    const createTerminal = (cols: number, rows: number) => {
      const terminal = new Terminal({ cols, rows, allowProposedApi: true });
      // Keep the real parser, buffer and serializer; only the DOM renderer is absent.
      vi.spyOn(terminal, "open").mockImplementation(() => {});
      vi.spyOn(terminal, "focus").mockImplementation(() => {});
      vi.spyOn(terminal, "refresh").mockImplementation(() => {});
      realTerminal = terminal;
      realSerializeAddon = new SerializeAddon();
      return terminal;
    };
    const bufferText = (terminal: XTerminal) => Array.from(
      { length: terminal.buffer.active.length },
      (_, line) => terminal.buffer.active.getLine(line)!.translateToString(true),
    ).join("\n").trimEnd();
    const parsed = (terminal: XTerminal) => new Promise<void>((resolve) => terminal.write("", resolve));
    const deliver = (bytes: Uint8Array) => socket.onmessage?.({
      data: bytes[0] === TERMINAL_DATA_TAG ? Uint8Array.from(bytes).buffer : new TextDecoder().decode(bytes),
    });
    const plane = new TerminalDataPlane({
      frame: (_ptyId, bytes) => deliver(bytes),
      actionOutput: () => {}, releaseExit: () => {}, overflow: () => {},
    }, { scrollback: 1_000, highBytes: 1_048_576, lowBytes: 524_288 });
    class ReplaySocket {
      binaryType: BinaryType = "arraybuffer";
      readonly readyState = 1;
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((event: { data: string | ArrayBuffer }) => void) | null = null;
      close() {}
      send(raw: string | ArrayBufferLike | Blob | ArrayBufferView) {
        const frame = TerminalDataClientFrameSchema().parse(JSON.parse(String(raw)));
        if (frame.t === "checkpoint") {
          const result = plane.checkpoint(frame.ptyId, frame.seq, frame.data, frame.size);
          socket.onmessage?.({ data: JSON.stringify({ t: "checkpointed", id: frame.id, ...result }) });
        } else if (frame.t === "reattach") {
          const replay = plane.reattach(frame.ptyId, frame.lastSeq, frame.cold);
          for (const chunk of replay.chunks) deliver(chunk.bytes);
          socket.onmessage?.({ data: JSON.stringify({ t: "reattached", id: frame.id, result: replay.result }) });
          plane.resume(frame.ptyId);
        }
      }
    }
    const socket = new ReplaySocket();
    const client = new TerminalDataSocket({ resolveUrl: async () => "ws://fixture.invalid", connect: () => socket });
    client.connect();
    await settle();
    socket.onopen?.();
    transport.dataReattach.mockImplementation((...args) => client.reattach(...args));
    transport.dataCheckpoint.mockImplementation((...args) => client.checkpoint(...args));
    plane.open("pty-1");
    useTerminalStore.getState().addTerminal("thread-1", "pty-1", "shell", { runSeq: 1, state: "running" });
    const live = createTerminal(43, 12);
    const first = render(<TerminalView ptyId="pty-1" visible={true} threadActive={true} />);
    await settle();
    await act(async () => {
      plane.inject("pty-1", new TextEncoder().encode("PS C:\\dev-wt\\mcode-terminal-io\\.dev\\fixture-repo> \r\nFINAL_OUTPUT\r\n"));
      plane.exited("pty-1", 0, 1);
      await parsed(live);
    });
    const expected = bufferText(live);
    expect(expected).toContain("FINAL_OUTPUT");
    expect(expected).toContain("[Process exited with code 0]");
    first.unmount();
    await settle();
    const restored = createTerminal(80, 24);
    const second = render(<TerminalView ptyId="pty-1" visible={true} threadActive={true} sessionState="exited" />);
    await settle();
    await act(async () => { await parsed(restored); });
    try {
      expect(bufferText(restored)).toBe(expected);
    } finally {
      second.unmount();
      await settle();
      client.dispose();
    }
  });

  it("shows replayed output and subsequent live output after mounting", async () => {
    let finishReattach: (value: { mode: "delta" }) => void = () => {};
    transport.dataReattach.mockReturnValueOnce(new Promise((resolve) => { finishReattach = resolve; }));
    await act(async () => {
      render(<TerminalView ptyId="pty-1" visible={true} threadActive={true} />);
    });
    await settle();
    act(() => {
      emitPtyData({ ptyId: "pty-1", seq: 0, payload: new TextEncoder().encode("replayed") });
    });
    expect(term.write.mock.calls).toEqual([]);
    await act(async () => { finishReattach({ mode: "delta" }); });
    act(() => {
      emitPtyData({ ptyId: "pty-1", seq: 1, payload: new TextEncoder().encode("live") });
    });
    expect(term.write.mock.calls.map(([data]) => typeof data === "string" ? data : new TextDecoder().decode(data))).toEqual(["replayed", "live"]);
  });

  it("writes retained output before an exit received while reattach is pending", async () => {
    useTerminalStore.getState().addTerminal("thread", "pty-1", "shell", { runSeq: 1, state: "running" });
    let finishReattach: (value: { mode: "delta" }) => void = () => {};
    transport.dataReattach.mockReturnValueOnce(new Promise((resolve) => { finishReattach = resolve; }));
    await act(async () => {
      render(<TerminalView ptyId="pty-1" visible={true} threadActive={true} />);
    });
    await settle();
    act(() => {
      emitPtyData({ ptyId: "pty-1", seq: 0, payload: new TextEncoder().encode("final output") });
      emitPtyExit({ ptyId: "pty-1", seq: 1, runSeq: 1, code: 0 });
    });
    expect(term.write.mock.calls).toEqual([]);
    await act(async () => { finishReattach({ mode: "delta" }); });
    await settle();
    const written = term.write.mock.calls.map(([data]) => typeof data === "string" ? data : new TextDecoder().decode(data)).join("");
    expect(written).toBe("final output\r\n\x1b[90m[Process exited with code 0]\x1b[0m\r\n");
  });

  it("ignores a queued exit from a run that restarted before replay flushes", async () => {
    useTerminalStore.getState().addTerminal("thread", "pty-1", "shell", { runSeq: 1, state: "running" });
    let finishReattach: (value: { mode: "delta" }) => void = () => {};
    transport.dataReattach.mockReturnValueOnce(new Promise((resolve) => { finishReattach = resolve; }));
    render(<TerminalView ptyId="pty-1" visible={true} threadActive={true} />);
    await settle();
    act(() => {
      emitPtyExit({ ptyId: "pty-1", seq: 1, runSeq: 1, code: 7 });
      useTerminalStore.getState().recordTerminalRestart("pty-1", 2);
    });
    await act(async () => { finishReattach({ mode: "delta" }); });
    await settle();
    expect(term.options.disableStdin).toBe(false);
    expect(term.write.mock.calls).toEqual([]);
    act(() => { onDataListener?.("echo running\r"); });
    expect(transport.dataWrite).toHaveBeenCalledWith("pty-1", "echo running\r");
  });

  it("deduplicates replayed exits at the last painted sequence", async () => {
    useTerminalStore.getState().addTerminal("thread", "pty-1", "shell", { runSeq: 1, state: "running" });
    render(<TerminalView ptyId="pty-1" visible={true} threadActive={true} />);
    await settle();
    act(() => {
      emitPtyExit({ ptyId: "pty-1", seq: 1, runSeq: 1, code: 7 });
      emitPtyExit({ ptyId: "pty-1", seq: 1, runSeq: 1, code: 7 });
    });
    const written = term.write.mock.calls.map(([data]) => typeof data === "string" ? data : new TextDecoder().decode(data)).join("");
    expect(written).toBe("\r\n\x1b[90m[Process exited with code 7]\x1b[0m\r\n");
    expect(transport.ptySetLastSeq).toHaveBeenLastCalledWith("pty-1", 1);
  });

  it("does not append an exit banner already restored in a checkpoint", async () => {
    useTerminalStore.getState().addTerminal("thread", "pty-1", "shell", { runSeq: 1, state: "exited", exitCode: 7 });
    const checkpoint = "final output\r\n[Process exited with code 7]\r\n";
    transport.dataReattach.mockImplementationOnce(async () => {
      emitPtyExit({ ptyId: "pty-1", seq: 2, runSeq: 1, code: 7 });
      return { mode: "checkpoint", checkpoint, checkpointThrough: 2, replayThrough: 2 };
    });
    render(<TerminalView ptyId="pty-1" visible={true} threadActive={true} />);
    await settle();
    expect(term.write.mock.calls.map(([data]) => typeof data === "string" ? data : new TextDecoder().decode(data)).join("")).toBe(checkpoint);
  });

  it("submits serialized state at the last painted sequence before cold disposal", async () => {
    const view = render(
      <TerminalView ptyId="pty-cold" visible={true} threadActive={true} />,
    );
    await settle();
    act(() => {
      emitPtyData({
        ptyId: "pty-cold",
        seq: 7,
        payload: new TextEncoder().encode("painted"),
      });
    });

    view.unmount();
    await settle();

    expect(transport.terminalDetachForSwitch).toHaveBeenCalledWith(
      "pty-cold",
      expect.any(Promise),
    );
  });

  it("notifies each effect disposal when Strict Mode probes the mount", async () => {
    const onDisposed = vi.fn();
    const view = render(
      <StrictMode>
        <TerminalView
          ptyId="pty-cold"
          visible={true}
          threadActive={true}
          onDisposed={onDisposed}
        />
      </StrictMode>,
    );
    await settle();

    expect(onDisposed).toHaveBeenCalledOnce();

    view.unmount();
    await vi.waitFor(() => {
      expect(onDisposed).toHaveBeenCalledTimes(2);
    });
  });

  it("does not resume after a paused replay batch paints during cleanup", async () => {
    let finishWrite: (() => void) | undefined;
    let resolveReattach: (value: { mode: "delta" }) => void = () => {};
    transport.dataReattach.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveReattach = resolve;
      }),
    );
    term.write.mockImplementation((data: string | Uint8Array, cb?: () => void) => {
      if (data instanceof Uint8Array) {
        finishWrite = () => {
          cb?.();
        };
        return;
      }
      cb?.();
    });

    const view = render(
      <TerminalView ptyId="pty-cold" visible={true} threadActive={true} />,
    );
    await settle();
    act(() => {
      emitPtyData({
        ptyId: "pty-cold",
        seq: 7,
        payload: new Uint8Array(262_145),
      });
      resolveReattach({ mode: "delta" });
    });
    await settle();
    expect(transport.dataPause).toHaveBeenCalledWith("pty-cold");
    transport.dataResume.mockClear();

    view.unmount();

    expect(transport.dataCheckpoint).not.toHaveBeenCalled();
    expect(term.dispose).not.toHaveBeenCalled();

    await act(async () => {
      serializedScreen = "painted";
      finishWrite?.();
    });
    await settle();

    expect(transport.dataCheckpoint).toHaveBeenCalledWith(
      "pty-cold",
      7,
      "painted",
      { cols: 80, rows: 24 },
    );
    expect(transport.dataResume).not.toHaveBeenCalled();
    expect(term.dispose).toHaveBeenCalledOnce();
  });

  it("waits for a boundary write before checkpointing and disposing", async () => {
    useTerminalStore.getState().addTerminal("thread", "pty-exit", "shell", { runSeq: 1, state: "running" });
    let finishBoundaryWrite: (() => void) | undefined;
    term.write.mockImplementation((data: string | Uint8Array, cb?: () => void) => {
      const text = typeof data === "string" ? data : new TextDecoder().decode(data);
      if (text.includes("Process exited")) {
        finishBoundaryWrite = () => {
          serializedScreen = text;
          cb?.();
        };
        return;
      }
      cb?.();
    });

    const view = render(
      <TerminalView ptyId="pty-exit" visible={true} threadActive={true} />,
    );
    await settle();
    act(() => {
      emitPtyExit({ ptyId: "pty-exit", seq: 1, runSeq: 1, code: 1 });
    });

    view.unmount();

    expect(transport.dataCheckpoint).not.toHaveBeenCalled();
    expect(term.dispose).not.toHaveBeenCalled();

    await act(async () => {
      finishBoundaryWrite?.();
    });
    await settle();

    expect(transport.dataCheckpoint).toHaveBeenCalledWith(
      "pty-exit",
      1,
      expect.stringContaining("Process exited with code 1"),
      { cols: 80, rows: 24 },
    );
    expect(term.dispose).toHaveBeenCalledOnce();
  });

  it("writes a serialized checkpoint before its contiguous delta", async () => {
    transport.dataReattach.mockImplementationOnce(async () => {
      emitPtyData({
        ptyId: "pty-cold",
        seq: 8,
        payload: new TextEncoder().encode("delta"),
      });
      return {
        mode: "checkpoint",
        checkpoint: "\u001b[31mred",
        checkpointThrough: 7,
      };
    });

    render(<TerminalView ptyId="pty-cold" visible={true} threadActive={true} />);
    await settle();

    const combined = term.write.mock.calls
      .map(([data]) =>
        typeof data === "string" ? data : new TextDecoder().decode(data),
      )
      .join("");
    expect(combined).toContain("\u001b[31mreddelta");
    expect(transport.ptySetLastSeq).toHaveBeenCalledWith("pty-cold", 8);
  });

  it("advances the processed floor for a checkpoint-only remount", async () => {
    transport.dataReattach.mockResolvedValueOnce({
      mode: "checkpoint",
      checkpoint: "checkpoint-only",
      checkpointThrough: 41,
    });

    render(<TerminalView ptyId="pty-cold" visible={true} threadActive={true} />);
    await settle();

    expect(transport.ptySetLastSeq).toHaveBeenCalledWith("pty-cold", 41);
    const checkpointWrite = term.write.mock.calls.find(
      ([data]) =>
        data instanceof Uint8Array &&
        new TextDecoder().decode(data) === "checkpoint-only",
    );
    expect(checkpointWrite).toBeDefined();
    expect(checkpointWrite?.[1]).toEqual(expect.any(Function));
  });

  // #748: viewport opens at the tail after replay completes.
  it("follows the tail (scrollToBottom) once replay completes", async () => {
    await act(async () => {
      render(<TerminalView ptyId="pty-1" visible={true} threadActive={true} />);
    });
    await settle();

    expect(term.scrollToBottom).toHaveBeenCalled();
  });

  // #746/#748: a gap in the retained window surfaces a trim banner at the top.
  it("writes a trim banner when the replay reports a gap", async () => {
    transport.dataReattach.mockImplementationOnce(async () => {
      emitPtyData({
        ptyId: "pty-2",
        seq: 12,
        payload: new TextEncoder().encode("unsafe-retained-tail"),
      });
      return {
        mode: "reset",
        discardThrough: 12,
      };
    });

    await act(async () => {
      render(<TerminalView ptyId="pty-2" visible={true} threadActive={true} />);
    });
    await settle();

    const wroteBanner = term.write.mock.calls.some(
      ([data]) => typeof data === "string" && data.includes("scrollback limit"),
    );
    expect(wroteBanner).toBe(true);
    expect(
      term.write.mock.calls.some(([data]) =>
        new TextDecoder().decode(
          typeof data === "string" ? new TextEncoder().encode(data) : data,
        ).includes("unsafe-retained-tail"),
      ),
    ).toBe(false);

    act(() => {
      emitPtyData({
        ptyId: "pty-2",
        seq: 13,
        payload: new TextEncoder().encode("future-safe"),
      });
    });
    expect(
      term.write.mock.calls.some(([data]) =>
        new TextDecoder().decode(
          typeof data === "string" ? new TextEncoder().encode(data) : data,
        ).includes("future-safe"),
      ),
    ).toBe(true);
  });

  // Remount path (shell-tab / thread switch): changing ptyId disposes the old
  // view and mounts a fresh one that reattaches independently.
  it("disposes and reattaches a fresh view when ptyId changes", async () => {
    const { rerender } = render(
      <TerminalView ptyId="pty-a" visible={true} threadActive={true} />,
    );
    await settle();
    expect(transport.dataReattach).toHaveBeenCalledWith("pty-a", -1, true);

    await act(async () => {
      rerender(<TerminalView ptyId="pty-b" visible={true} threadActive={true} />);
    });
    await settle();

    // Old view torn down (its per-pty seq tracking is cleared)...
    expect(transport.ptyDeleteLastSeq).toHaveBeenCalledWith("pty-a");
    // ...and the new pty reattaches at its own latest output.
    expect(transport.dataReattach).toHaveBeenCalledWith("pty-b", -1, true);
  });

  // #749: the replay burst is written in a single batched term.write rather
  // than one main-thread task per chunk.
  it("batches replayed frames into a single term.write", async () => {
    let resolveReattach: (v: { mode: "delta" }) => void = () => {};
    transport.dataReattach.mockReturnValueOnce(
      new Promise((r) => {
        resolveReattach = r;
      }),
    );

    await act(async () => {
      render(<TerminalView ptyId="pty-batch" visible={true} threadActive={true} />);
    });
    await settle(); // mounted with listeners attached; reattach still pending
    expect(term.write.mock.calls).toEqual([]);

    // Replay and live frames can arrive out of order while the gate is open;
    // a repeated frame may also be redelivered when the paused stream resumes.
    await act(async () => {
      emitPtyData({ ptyId: "pty-batch", seq: 2, payload: new Uint8Array([67]) });
      emitPtyData({ ptyId: "pty-batch", seq: 1, payload: new Uint8Array([66]) });
      emitPtyData({ ptyId: "pty-batch", seq: 2, payload: new Uint8Array([67]) });
    });

    await act(async () => {
      resolveReattach({ mode: "delta" });
    });
    await settle();

    const dataWrites = term.write.mock.calls.filter(
      ([data]) => data instanceof Uint8Array,
    );
    expect(dataWrites.length).toBe(1);
    expect(Array.from(dataWrites[0][0] as Uint8Array)).toEqual([66, 67]);

    term.write.mockClear();
    act(() => {
      emitPtyData({ ptyId: "pty-batch", seq: 1, payload: new Uint8Array([66]) });
      emitPtyData({ ptyId: "pty-batch", seq: 2, payload: new Uint8Array([67]) });
      emitPtyData({ ptyId: "pty-batch", seq: 3, payload: new Uint8Array([68]) });
    });

    const tailWrites = term.write.mock.calls.filter(
      ([data]) => data instanceof Uint8Array,
    );
    expect(tailWrites).toHaveLength(1);
    expect(Array.from(tailWrites[0][0] as Uint8Array)).toEqual([68]);
  });

  it("keeps a cold view hidden until replay has painted", async () => {
    let resolveReattach: (value: { mode: "delta" }) => void = () => {};
    let finishReplayWrite: (() => void) | undefined;
    transport.dataReattach.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveReattach = resolve;
      }),
    );
    term.write.mockImplementation((data: string | Uint8Array, cb?: () => void) => {
      if (data instanceof Uint8Array) {
        finishReplayWrite = cb;
        return;
      }
      cb?.();
    });

    const { container } = render(
      <TerminalView ptyId="pty-cold" visible={true} threadActive={true} />,
    );
    await settle();

    await act(async () => {
      emitPtyData({ ptyId: "pty-cold", seq: 0, payload: new Uint8Array([65]) });
      resolveReattach({ mode: "delta" });
    });
    await settle();

    const terminalRoot = container.firstElementChild as HTMLElement;
    expect(terminalRoot.dataset.terminalHydrated).toBe("false");
    expect(terminalRoot.style.visibility).toBe("hidden");

    await act(async () => {
      finishReplayWrite?.();
    });
    await settle();

    expect(terminalRoot.dataset.terminalHydrated).toBe("true");
    expect(terminalRoot.style.visibility).toBe("visible");
  });

  // A browser ignores focus() on an element under visibility: hidden, so only a focus call made while the view
  // shows puts keys into the shell. Each call records the visibility it saw.
  describe("focus when a cold view appears", () => {
    let focusVisibility: string[] = [];

    afterEach(() => {
      term.focus.mockReset();
    });

    async function mountColdView(): Promise<() => Promise<void>> {
      let resolveReattach: (value: { mode: "delta" }) => void = () => {};
      let finishReplayWrite: (() => void) | undefined;
      transport.dataReattach.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveReattach = resolve;
        }),
      );
      term.write.mockImplementation((data: string | Uint8Array, cb?: () => void) => {
        if (data instanceof Uint8Array) {
          finishReplayWrite = cb;
          return;
        }
        cb?.();
      });
      focusVisibility = [];
      term.focus.mockImplementation(() => {
        const view = document.querySelector<HTMLElement>('[data-testid="terminal-render-content"]');
        focusVisibility.push(view?.style.visibility ?? "");
      });

      render(<TerminalView ptyId="pty-cold" visible={true} threadActive={true} />);
      await settle();
      await act(async () => {
        emitPtyData({ ptyId: "pty-cold", seq: 0, payload: new Uint8Array([65]) });
        resolveReattach({ mode: "delta" });
      });
      await settle();

      return async () => {
        await act(async () => {
          finishReplayWrite?.();
        });
        await settle();
      };
    }

    // Ctrl+J on a thread whose shell last showed on another thread mounts it cold; typing must reach the shell.
    it("focuses the terminal once its replay paints and the view shows", async () => {
      const paintReplay = await mountColdView();

      await paintReplay();

      expect(focusVisibility).toContain("visible");
    });

    it("leaves focus where the user moved it while the view loaded", async () => {
      const paintReplay = await mountColdView();
      const composer = document.createElement("textarea");
      document.body.append(composer);
      composer.focus();

      await paintReplay();

      expect(focusVisibility).not.toContain("visible");
      composer.remove();
    });
  });

  describe("terminal query replies during replay", () => {
    // Built in the test realm: jsdom's TextEncoder returns a Uint8Array that fails the mock's instanceof check.
    const DEVICE_ATTRIBUTES_QUERY = new Uint8Array([0x1b, 0x5b, 0x63]);
    const DEVICE_ATTRIBUTES_REPLY = "\u001b[?1;2c";

    // xterm answers a query while it parses it, before the write callback.
    beforeEach(() => {
      term.write.mockImplementation((data: string | Uint8Array, cb?: () => void) => {
        if (data instanceof Uint8Array && new TextDecoder().decode(data).includes("\u001b[c")) {
          onDataListener?.(DEVICE_ATTRIBUTES_REPLY);
        }
        cb?.();
      });
    });

    const sentReplies = () =>
      transport.dataWrite.mock.calls.filter(
        (call) => (call as unknown as [string, string])[1] === DEVICE_ATTRIBUTES_REPLY,
      );

    async function mountColdReattach(result: RestoreResult, frames: readonly number[]) {
      let resolveReattach: (value: RestoreResult) => void = () => {};
      transport.dataReattach.mockReturnValueOnce(new Promise((resolve) => { resolveReattach = resolve; }));
      render(<TerminalView ptyId="pty-cold" visible={true} threadActive={true} />);
      await settle();
      // The replay and the reply share one socket, so the replayed frames come first.
      for (const seq of frames) {
        await act(async () => {
          emitPtyData({ ptyId: "pty-cold", seq, payload: DEVICE_ATTRIBUTES_QUERY });
        });
      }
      await act(async () => {
        resolveReattach(result);
      });
      await settle();
    }

    it("does not answer retained queries the replay carries", async () => {
      await mountColdReattach({ mode: "delta", replayThrough: 3 }, [1, 2, 3]);

      expect(term.write.mock.calls.filter(([data]) => data instanceof Uint8Array)).toHaveLength(1);
      expect(sentReplies()).toHaveLength(0);
    });

    it("still answers a query newer than the replay", async () => {
      await mountColdReattach({ mode: "delta", replayThrough: 2 }, [1, 2, 3]);

      expect(sentReplies()).toHaveLength(1);
    });

    it("answers the tail that follows a checkpoint", async () => {
      await mountColdReattach(
        { mode: "checkpoint", checkpoint: "screen", checkpointThrough: 4, replayThrough: 5 },
        [5],
      );

      expect(sentReplies()).toHaveLength(1);
    });
  });

  it("stops forwarding input as soon as the PTY exits", async () => {
    useTerminalStore.getState().addTerminal("thread", "pty-exit", "shell", { runSeq: 1, state: "running" });
    render(<TerminalView ptyId="pty-exit" visible={true} threadActive={true} />);
    await settle();
    transport.dataWrite.mockClear();

    await act(async () => {
      emitPtyExit({ ptyId: "pty-exit", seq: 1, runSeq: 1, code: 1 });
      onDataListener?.("echo after exit\r");
    });

    expect(transport.dataWrite).not.toHaveBeenCalled();
    expect(term.options.disableStdin).toBe(true);
  });

  it("accepts input again when a rerun relaunches a command in an exited terminal", async () => {
    const { rerender } = render(<TerminalView ptyId="pty-exit" visible={true} threadActive={true} sessionState="exited" />);
    await settle();
    expect(term.options.disableStdin).toBe(true);

    rerender(<TerminalView ptyId="pty-exit" visible={true} threadActive={true} sessionState="running" />);
    await settle();
    transport.dataWrite.mockClear();
    await act(async () => {
      onDataListener?.("echo after rerun\r");
    });

    expect(term.options.disableStdin).toBe(false);
    expect(transport.dataWrite).toHaveBeenCalledWith("pty-exit", "echo after rerun\r");
  });

  // Regression: an exited PTY must remain mounted so its completed output and
  // recovery actions stay available to the user.
  it("retains exited output and exposes restart and close actions", async () => {
    retainTerminal("pty-exit");

    render(
      <TerminalView
        ptyId="pty-exit"
        ownerScopeId="thread-1"
        sessionState="exited"
        exit={{ code: 1, signal: null, reason: "natural" }}
        visible={true}
        threadActive={true}
      />,
    );
    await settle();

    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Process exited with code 1");
    expect(within(status).queryByRole("button")).toBeNull();
    expect(screen.getByTestId("terminal-render-content")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Restart" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close terminal" })).toBeInTheDocument();
  });

  it("offers no shell retry for an exited terminal that has no owner scope, such as an action's", async () => {
    retainTerminal("pty-exit");

    render(
      <TerminalView
        ptyId="pty-exit"
        sessionState="exited"
        exit={{ code: 1, signal: null, reason: "natural" }}
        visible={true}
        threadActive={true}
      />,
    );
    await settle();

    expect(screen.queryByRole("button", { name: "Restart" })).toBeNull();
    expect(screen.getByRole("button", { name: "Close terminal" })).toBeInTheDocument();
  });

  it("shows the shell starting until it prints text, not just control sequences", async () => {
    render(
      <TerminalView ptyId="pty-start" ownerScopeId="thread-1" shellLabel="pwsh" visible={true} threadActive={true} />,
    );
    await settle();

    expect(screen.getByText("Starting pwsh")).toBeInTheDocument();

    // ConPTY's opening chunk: modes, a cleared screen, the cursor home, and the window title, but no text.
    act(() => {
      emitPtyData({
        ptyId: "pty-start",
        seq: 1,
        payload: new TextEncoder().encode("\x1b[?9001h\x1b[?1004h\x1b[?25l\x1b[2J\x1b[m\x1b[H\x1b]0;pwsh.exe\x07\x1b[?25h\r\n"),
      });
    });
    await settle();
    expect(screen.getByText("Starting pwsh")).toBeInTheDocument();

    act(() => {
      emitPtyData({ ptyId: "pty-start", seq: 2, payload: new TextEncoder().encode("PS> ") });
    });
    await settle();

    expect(screen.queryByText("Starting pwsh")).toBeNull();
  });

  it("does not claim an exited terminal is starting", async () => {
    retainTerminal("pty-exit");
    render(
      <TerminalView
        ptyId="pty-exit"
        ownerScopeId="thread-1"
        shellLabel="pwsh"
        sessionState="exited"
        exit={{ code: null, signal: null, reason: "natural" }}
        visible={true}
        threadActive={true}
      />,
    );
    await settle();

    expect(screen.queryByText("Starting pwsh")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Process exited");
  });

  it("shows why a failed terminal stopped and respawns it on Retry", async () => {
    retainTerminal("pty-failed", "thread-1", "failed");
    render(
      <TerminalView
        ptyId="pty-failed"
        ownerScopeId="thread-1"
        sessionState="failed"
        exit={{ code: null, signal: null, reason: "host-crash" }}
        visible={true}
        threadActive={true}
      />,
    );
    await settle();

    expect(screen.getByRole("status")).toHaveTextContent("Terminal failed: the terminal host crashed.");
    await act(async () => {
      screen.getByRole("button", { name: "Retry" }).click();
      await Promise.resolve();
    });
    await settle();

    expect(transport.terminalCreate).toHaveBeenCalledWith("thread-1", "pty-failed");
    expect(useTerminalStore.getState().terminals["thread-1"]).toEqual([
      expect.objectContaining({ id: "pty-replacement" }),
    ]);
  });

  // Regression: retry must replace the retained PTY atomically, or the old
  // tombstone would continue consuming the session capacity.
  it("restarts an exited PTY by sending its replacement ID and replacing store state", async () => {
    retainTerminal("pty-replace");

    render(
      <TerminalView
        ptyId="pty-replace"
        ownerScopeId="thread-1"
        sessionState="exited"
        exit={{ code: 1, signal: null, reason: "natural" }}
        visible={true}
        threadActive={true}
      />,
    );
    await settle();

    await act(async () => {
      screen.getByRole("button", { name: "Restart" }).click();
      await Promise.resolve();
    });
    await settle();

    expect(transport.terminalCreate).toHaveBeenCalledWith("thread-1", "pty-replace");
    expect(useTerminalStore.getState().terminals["thread-1"]).toEqual([
      expect.objectContaining({ id: "pty-replacement", threadId: "thread-1" }),
    ]);
    expect(useTerminalStore.getState().ptyToThread["pty-replace"]).toBeUndefined();
  });

  // Regression: reload after a replay gap must restore focus to the visible
  // terminal when its retained output becomes available again.
  it("restores terminal focus after reloading output following a replay gap", async () => {
    render(<TerminalView ptyId="pty-gap" visible={true} threadActive={true} />);
    await settle();
    term.focus.mockClear();
    transport.dataReattach.mockClear();

    act(() => {
      emitPtyReconnectGap({ ptyId: "pty-gap" });
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Some earlier output is unavailable. The retained output is shown below.",
    );

    await act(async () => {
      screen.getByRole("button", { name: "Reload available output" }).click();
      await Promise.resolve();
    });
    await settle();

    expect(transport.dataReattach).toHaveBeenCalledWith("pty-gap", -1, true);
    expect(term.focus).toHaveBeenCalled();
  });

  describe("while an Action's run waits for approval", () => {
    function seedActionTerminal(status: "awaiting-approval" | "running"): void {
      useTerminalStore.setState({
        terminals: {
          "thread-1": [{ id: "pty-1", threadId: "thread-1", label: "web", state: "running", kind: "action", actionId: "web" }],
        },
        activeTerminalByScope: { "thread-1": "pty-1" },
        ptyToThread: { "pty-1": "thread-1" },
      });
      useProjectActionStore.setState({
        runsByThread: {
          "thread-1": {
            web: {
              threadId: "thread-1",
              workspaceId: "workspace-1",
              actionId: "web",
              runId: "run-1",
              revision: 0,
              terminalSessionId: "pty-1",
              trigger: "manual",
              actionName: "web",
              status,
              snapshot: { platform: "linux", script: "bun run dev", checkoutPath: "/repo", terminal: null, environmentNames: [], approval: null },
              createdAt: "2026-08-22T12:00:00.000Z",
              startedAt: null,
              finishedAt: null,
              exitCode: null,
              port: null,
            },
          },
        },
      });
    }

    // The approval card owns the keyboard until Run, so Enter must reach its button.
    it("leaves keyboard focus with the approval card, even on a terminal reused for a changed command", async () => {
      seedActionTerminal("awaiting-approval");
      render(<TerminalView ptyId="pty-1" visible={true} threadActive={true} />);
      await settle();

      expect(term.focus).not.toHaveBeenCalled();
    });

    it("focuses the terminal once the run has started", async () => {
      seedActionTerminal("running");
      render(<TerminalView ptyId="pty-1" visible={true} threadActive={true} />);
      await settle();

      expect(term.focus).toHaveBeenCalled();
    });
  });

  // Regression: legacy Terminal must not expose a diagnostics action whose
  // route is unsupported.
  it("hides diagnostics for the legacy backend", async () => {
    render(
      <TerminalView
        ptyId="pty-legacy"
        sessionState="exited"
        exit={{ code: 1, signal: null, reason: "natural" }}
        diagnosticsAvailable={false}
        visible={true}
        threadActive={true}
      />,
    );
    await settle();
    expect(screen.queryByRole("button", { name: "Copy diagnostics" })).toBeNull();
  });

  // Regression: modern diagnostics copy must contain only the redacted bundle.
  it("copies only the redacted diagnostics bundle", async () => {
    const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard });
    const safeBundle: Awaited<ReturnType<typeof mockTransport.terminalDiagnostics>> & { redacted: boolean } = {
      contractVersion: 1,
      backend: "legacy",
      redacted: true,
      generatedAt: "2026-10-27T10:00:00.000Z",
      health: {
        contractVersion: 1,
        state: "healthy",
        hostGeneration: "0",
        activeSessions: 0,
        lastHeartbeatMsAgo: null,
        queueBytes: 0,
        eventLoopLagMs: 0,
        hostRssBytes: "0",
      },
      events: [],
      counters: [],
      histograms: [],
    };
    transport.terminalDiagnostics.mockResolvedValueOnce(safeBundle);

    render(
      <TerminalView
        ptyId="pty-diagnostics"
        sessionState="exited"
        exit={{ code: 1, signal: null, reason: "natural" }}
        diagnosticsAvailable={true}
        visible={true}
        threadActive={true}
      />,
    );
    await settle();
    await act(async () => {
      screen.getByRole("button", { name: "Copy diagnostics" }).click();
      await Promise.resolve();
    });
    await settle();

    expect(clipboard.writeText).toHaveBeenCalledWith(JSON.stringify(safeBundle));
    expect(clipboard.writeText.mock.calls[0]?.[0]).not.toMatch(
      /command|output|cwd|path|environment|secret/i,
    );
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: originalClipboard });
  });

  // Regression: JavaScript offsets must not be used as xterm columns after a
  // wide CJK cell, and unsafe targets must never reach openIn.
  it("returns all safe links with wide-cell ranges and rejects unsafe activation targets", async () => {
    const text = "界 /workspace/src/a.ts:8 /workspace/src/b.ts:12 ../../evil.ts:2";
    activeLine = makeLine(text);
    render(<TerminalView ptyId="pty-links" visible={true} threadActive={true} />);
    await settle();

    let links: TerminalLink[] | undefined;
    linkProvider?.provideLinks(1, (provided) => {
      links = provided;
    });

    expect(bufferActive.getLine).toHaveBeenCalledWith(0);
    expect(links).toHaveLength(2);
    expect(links?.map((link) => link.range)).toEqual([
      { start: { x: 4, y: 1 }, end: { x: 24, y: 1 } },
      { start: { x: 26, y: 1 }, end: { x: 47, y: 1 } },
    ]);
    expect(activeLine?.getCell(links![0]!.range.end.x)?.getChars()).toBe(" ");
    expect(activeLine?.getCell(links![1]!.range.end.x)?.getChars()).toBe(" ");
    links?.[0]?.activate();
    await settle();
    expect(transport.openIn).toHaveBeenCalledWith("code", "/workspace/src/a.ts", 8);
    expect(transport.openIn).toHaveBeenCalledTimes(1);
    expect(transport.openIn).not.toHaveBeenCalledWith("code", "../../evil.ts", 2);
  });

  it("links a web URL on the hovered row", async () => {
    activeLine = makeLine("ready http://localhost:5173/");
    render(<TerminalView ptyId="pty-links" visible={true} threadActive={true} />);
    await settle();

    let links: TerminalLink[] | undefined;
    linkProvider?.provideLinks(3, (provided) => {
      links = provided;
    });

    expect(bufferActive.getLine).toHaveBeenCalledWith(2);
    expect(links).toEqual([
      expect.objectContaining({
        text: "http://localhost:5173/",
        range: { start: { x: 7, y: 3 }, end: { x: 28, y: 3 } },
      }),
    ]);
  });

  it("keeps the warm view and requests only output after its last sequence", async () => {
    const { rerender } = render(
      <TerminalView ptyId="pty-warm" visible={true} threadActive={true} />,
    );
    await settle();

    await act(async () => {
      emitPtyData({ ptyId: "pty-warm", seq: 5, payload: new Uint8Array([65]) });
    });
    rerender(
      <TerminalView ptyId="pty-warm" visible={false} threadActive={false} />,
    );
    await settle();
    expect(transport.dataPause).not.toHaveBeenCalled();

    rerender(
      <TerminalView ptyId="pty-warm" visible={true} threadActive={true} />,
    );
    await settle();

    expect(transport.dataReattach).toHaveBeenCalledTimes(1);
    expect(term.dispose).not.toHaveBeenCalled();
  });
});

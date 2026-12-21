import { beforeEach, describe, expect, it, vi } from "vitest";
import { Layer, ManagedRuntime } from "effect";
import { makeBoundaryRunner } from "@mcode/shared/effect";

const spillTest = vi.hoisted(() => ({
  ipcHandlers: {} as Record<string, (...args: unknown[]) => unknown>,
  mkdir: vi.fn(),
  writeFile: vi.fn(),
  readdir: vi.fn(),
  stat: vi.fn(),
  unlink: vi.fn(),
  window: { isDestroyed: vi.fn(() => false) } as { isDestroyed: ReturnType<typeof vi.fn> } | null,
}));

vi.mock("node:crypto", () => ({
  randomUUID: vi.fn(() => "11111111-1111-4111-8111-111111111111"),
}));

vi.mock("node:fs/promises", () => ({
  mkdir: spillTest.mkdir,
  writeFile: spillTest.writeFile,
  readdir: spillTest.readdir,
  stat: spillTest.stat,
  unlink: spillTest.unlink,
}));

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: vi.fn(() => spillTest.window) },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      spillTest.ipcHandlers[channel] = handler;
    }),
  },
}));

vi.mock("@mcode/shared", async () => {
  const actual = await vi.importActual<typeof import("@mcode/shared")>("@mcode/shared");
  return {
    ...actual,
    getMcodeDir: vi.fn(() => "C:\\mcode-data"),
    spillWorkspaceDirSegment: vi.fn(() => "workspace-a"),
  };
});

import { persistBrowserCaptureSpill, registerSpillHandlers } from "../spill-store.js";

const VALID_SPILL_PATH = "browser-capture-spill/workspace-a/11111111-1111-4111-8111-111111111111.json";

describe("Preview capture spill store", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-14T12:00:00Z"));
    for (const channel of Object.keys(spillTest.ipcHandlers)) delete spillTest.ipcHandlers[channel];
    spillTest.mkdir.mockReset().mockResolvedValue(undefined);
    spillTest.writeFile.mockReset().mockResolvedValue(undefined);
    spillTest.readdir.mockReset().mockResolvedValue([]);
    spillTest.stat.mockReset();
    spillTest.unlink.mockReset().mockResolvedValue(undefined);
    spillTest.window = { isDestroyed: vi.fn(() => false) };
  });

  it("writes only the bounded spill fields under the Preview spill root", async () => {
    const result = await persistBrowserCaptureSpill(" workspace-A ", {
      schemaVersion: 2,
      capturedAt: "2026-08-14T11:59:00.000Z",
      pageUrl: "https://example.test/page",
      pageTitle: "Example",
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      selectorHint: null,
      visibleTextExcerpt: "full visible text",
      headingOutline: "H1: Example",
      failedRequests: [{ url: "https://example.test/fail", statusCode: 500 }],
    });

    expect(result).toEqual({
      appDataPath: VALID_SPILL_PATH,
      absolutePath: expect.stringMatching(/browser-capture-spill[\\/]workspace-a[\\/]11111111-1111-4111-8111-111111111111\.json$/),
    });
    expect(spillTest.mkdir).toHaveBeenCalledWith(
      expect.stringMatching(/browser-capture-spill[\\/]workspace-a$/),
      { recursive: true },
    );
    const body = JSON.parse(spillTest.writeFile.mock.calls[0]![1] as string) as Record<string, unknown>;
    expect(body).toEqual({
      schemaVersion: 1,
      capturedAt: "2026-08-14T11:59:00.000Z",
      pageUrl: "https://example.test/page",
      pageTitle: "Example",
      fields: {
        visibleTextExcerpt: "full visible text",
        headingOutline: "H1: Example",
      },
    });
    expect(await persistBrowserCaptureSpill("   ", {} as never)).toBeNull();
  });

  it("releases only validated Preview spill paths", async () => {
    registerSpillHandlers();
    const release = spillTest.ipcHandlers["preview:release-browser-capture-spill"]!;

    await release(
      { sender: {} },
      [
        VALID_SPILL_PATH,
        "browser-capture-spill/../secrets.json",
        "browser-capture-spill/workspace-a/not-a-uuid.json",
        42,
      ],
    );

    expect(spillTest.unlink).toHaveBeenCalledOnce();
    expect(spillTest.unlink).toHaveBeenCalledWith(
      expect.stringMatching(/browser-capture-spill[\\/]workspace-a[\\/]11111111-1111-4111-8111-111111111111\.json$/),
    );
  });

  it("runs one bounded startup prune and deletes only stale JSON files", async () => {
    spillTest.readdir
      .mockResolvedValueOnce([
        { name: "workspace-a", isDirectory: () => true },
        { name: "loose.json", isDirectory: () => false },
      ])
      .mockResolvedValueOnce(["stale.json", "fresh.json", "note.txt"]);
    spillTest.stat.mockImplementation(async (path: string) => ({
      mtimeMs: path.endsWith("stale.json") ? Date.now() - 8 * 24 * 60 * 60 * 1000 : Date.now(),
    }));
    registerSpillHandlers();

    await vi.advanceTimersByTimeAsync(120_000);

    expect(spillTest.readdir).toHaveBeenCalledTimes(2);
    expect(spillTest.stat).toHaveBeenCalledTimes(2);
    expect(spillTest.unlink).toHaveBeenCalledOnce();
    expect(spillTest.unlink).toHaveBeenCalledWith(expect.stringMatching(/[\\/]stale\.json$/));
  });

  it("preserves the original spill write rejection", async () => {
    registerSpillHandlers();
    const failure = Object.assign(new Error("storage unavailable"), { code: "ENOSPC" });
    spillTest.writeFile.mockRejectedValueOnce(failure);

    await expect(persistBrowserCaptureSpill("workspace-A", {
      schemaVersion: 2,
      capturedAt: "2026-08-14T11:59:00.000Z",
      pageUrl: "https://example.test/page",
      pageTitle: "Example",
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      selectorHint: null,
    })).rejects.toBe(failure);
  });

  it("does not write a spill after its runtime closes during directory creation", async () => {
    let finishMkdir: () => void = () => { throw new Error("directory creation not started"); };
    let acknowledgeMkdir: () => void = () => {};
    const mkdirStarted = new Promise<void>((resolve) => { acknowledgeMkdir = resolve; });
    spillTest.mkdir.mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishMkdir = resolve;
      acknowledgeMkdir();
    }));
    const runtime = ManagedRuntime.make(Layer.empty);
    registerSpillHandlers(makeBoundaryRunner(runtime));
    const writing = persistBrowserCaptureSpill("workspace-A", {
      schemaVersion: 2,
      capturedAt: "2026-08-14T11:59:00.000Z",
      pageUrl: "https://example.test/page",
      pageTitle: "Example",
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      selectorHint: null,
    });
    const rejected = expect(writing).rejects.toThrow();
    await mkdirStarted;

    await runtime.dispose();
    finishMkdir();
    await rejected;
    await vi.advanceTimersByTimeAsync(0);

    expect(spillTest.writeFile).not.toHaveBeenCalled();
  });

  it("stops startup and post-write pruning when its runtime closes", async () => {
    const runtime = ManagedRuntime.make(Layer.empty);
    registerSpillHandlers(makeBoundaryRunner(runtime));
    await persistBrowserCaptureSpill("workspace-A", {
      schemaVersion: 2,
      capturedAt: "2026-08-14T11:59:00.000Z",
      pageUrl: "https://example.test/page",
      pageTitle: "Example",
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      selectorHint: null,
    });
    await runtime.dispose();

    await vi.advanceTimersByTimeAsync(150_000);

    expect(spillTest.readdir).not.toHaveBeenCalled();
    expect(spillTest.unlink).not.toHaveBeenCalled();
  });

  it("interrupts a prune before it scans a workspace after closure", async () => {
    let finishRead: (entries: unknown[]) => void = () => { throw new Error("prune not started"); };
    spillTest.readdir.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
    const stop = registerSpillHandlers();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(spillTest.readdir).toHaveBeenCalledTimes(1);

    stop();
    finishRead([{ name: "workspace-a", isDirectory: () => true }]);
    await vi.advanceTimersByTimeAsync(0);

    expect(spillTest.readdir).toHaveBeenCalledTimes(1);
    expect(spillTest.stat).not.toHaveBeenCalled();
  });
});

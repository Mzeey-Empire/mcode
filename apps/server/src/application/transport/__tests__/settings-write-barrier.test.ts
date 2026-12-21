import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { WebSocket } from "ws";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import { routeMessage, type RouterDeps } from "../ws-router.js";
import { _resetForTest, addClient, subscribeClientToThread } from "../push.js";
import { SettingsService, type SettingsFileSystem } from "../../../features/settings/settings-service.js";
import { createOwnedTestDatabase, type OwnedTestDatabase } from "../../../features/projects/testing/owned-test-database.js";
import { openReadOnlyDatabase } from "../../../runtime/persistence/sqlite/read-only-database.js";
import { ThreadRepo } from "../../../features/thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../../../features/projects/persistence/workspace-repo.js";

let directory: string;
let storage: OwnedTestDatabase;
let reader: ReturnType<typeof openReadOnlyDatabase>;
let settings: SettingsService;

beforeEach(() => {
  directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-settings-barrier-"));
  vi.stubEnv("MCODE_DATA_DIR", directory);
  storage = createOwnedTestDatabase();
  reader = openReadOnlyDatabase(storage.db.filename);
});

afterEach(async () => {
  settings.dispose();
  _resetForTest();
  reader.close(true);
  await storage.close();
  vi.unstubAllEnvs();
  NodeFS.rmSync(directory, { recursive: true, force: true });
});

function socket(received: string[]): WebSocket {
  return {
    readyState: 1,
    OPEN: 1,
    bufferedAmount: 0,
    terminate: vi.fn(),
    send: ((data: string, callback?: (error?: Error) => void) => {
      received.push(String(data));
      callback?.();
    }) as WebSocket["send"],
  } as unknown as WebSocket;
}

it("completes an unrelated Thread's request and push while a settings write is held", async () => {
  let enterWrite!: () => void;
  const writeEntered = new Promise<void>((resolve) => { enterWrite = resolve; });
  let releaseWrite!: () => void;
  const writeReleased = new Promise<void>((resolve) => { releaseWrite = resolve; });
  const fileSystem: SettingsFileSystem = {
    readFile: (path, encoding) => NodeFSPromises.readFile(path, encoding),
    async writeFile(path, data, encoding) {
      enterWrite();
      await writeReleased;
      await NodeFSPromises.writeFile(path, data, encoding);
    },
    rename: (from, to) => NodeFSPromises.rename(from, to),
    copyFile: (from, to, mode) => NodeFSPromises.copyFile(from, to, mode),
    mkdir: (path, options) => NodeFSPromises.mkdir(path, options),
    rm: (path, options) => NodeFSPromises.rm(path, options),
    stat: (path) => NodeFSPromises.stat(path),
  };
  settings = new SettingsService({ fileSystem });
  await settings.load();

  const workspaces = new WorkspaceRepo(reader, storage.writer);
  const threads = new ThreadRepo(reader, storage.writer);
  const workspace = await workspaces.create("Project", directory, false);
  const thread = await threads.create(workspace.id, "Unrelated", "direct", "main");
  const received: string[] = [];
  const client = socket(received);
  addClient(client);
  subscribeClientToThread(client, thread.id);
  const deps = {
    settingsService: settings,
    effectRunner: { run: runBoundary, start: startBoundary },
    threadRepo: threads,
    threadCompletionService: {
      complete: async (threadId: string) => ({
        ok: true,
        thread: await threads.complete(threadId, "2026-12-14T08:00:00.000Z", "2026-12-21T08:00:00.000Z"),
      }),
    },
  } as unknown as RouterDeps;

  const update = routeMessage(JSON.stringify({
    id: "settings-held",
    method: "settings.update",
    params: { appearance: { theme: "light" } },
  }), deps);
  await writeEntered;

  const completion = await routeMessage(JSON.stringify({
    id: "unrelated-thread",
    method: "thread.complete",
    params: { threadId: thread.id },
  }), deps);

  expect(completion.result).toMatchObject({ ok: true, thread: { id: thread.id } });
  await vi.waitFor(() => {
    expect(received.map((message) => JSON.parse(message) as { channel?: string })).toContainEqual(
      expect.objectContaining({ channel: "thread.lifecycleChanged", data: expect.objectContaining({ thread: expect.objectContaining({ id: thread.id }) }) }),
    );
  });
  expect(received.some((message) => message.includes("settings.changed"))).toBe(false);
  expect(NodeFS.existsSync(NodePath.join(directory, "settings.json"))).toBe(false);

  releaseWrite();
  const response = await update;

  expect(response.result).toMatchObject({ appearance: { theme: "light" } });
  expect(JSON.parse(NodeFS.readFileSync(NodePath.join(directory, "settings.json"), "utf-8"))).toMatchObject({
    appearance: { theme: "light" },
    model: { defaults: { id: getDefaultSettings().model.defaults.id } },
  });
  await vi.waitFor(() => expect(received.some((message) => message.includes("settings.changed"))).toBe(true));
});

import "reflect-metadata";
import { createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { workspaceMoves } from "../../../../runtime/persistence/sqlite/schema.js";
import { WorkspaceMoveStore } from "../../../projects/persistence/workspace-move-store.js";
import { createThreadPersistenceTestRuntime } from "../../testing/thread-persistence-test-runtime.js";
import { ThreadMovePreflightService } from "../thread-move-preflight.js";

const NOW = new Date("2026-11-26T12:00:00.000Z");

type RecordedMove = {
  destination: string;
  createdAt: string;
  completionSequence?: number;
  /** A later write to the row, such as source cleanup, that leaves its completion order alone. */
  touchedAt?: string;
  phase?: "intent" | "done";
  result?: { status: "created"; workspaceId: string } | { status: "failed"; error: string } | null;
};

function createdMove(destination: string, createdAt: string, completionSequence: number): RecordedMove {
  return { destination, createdAt, completionSequence, phase: "done", result: { status: "created", workspaceId: "no-project-1" } };
}

function failedMove(destination: string, createdAt: string, completionSequence: number): RecordedMove {
  return { destination, createdAt, completionSequence, phase: "done", result: { status: "failed", error: "The folder was in use" } };
}

describe("ThreadMovePreflightService", () => {
  let folder: string;

  beforeEach(() => {
    folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-preflight-"));
  });
  afterEach(() => {
    NodeFS.rmSync(folder, { recursive: true, force: true });
  });

  function service(options: {
    threads?: ReturnType<typeof createMockThread>[];
    kind?: "no_project" | "project";
    folderName?: string;
    projects?: ReturnType<typeof createMockWorkspace>[];
    moves?: RecordedMove[];
  } = {}, database = createThreadPersistenceTestRuntime().database) {
    const path = options.folderName ? NodePath.join(folder, options.folderName) : folder;
    const workspace = createMockWorkspace({ id: "no-project-1", kind: options.kind ?? "no_project", path });
    const threads = [createMockThread({ id: "mine", workspace_id: workspace.id, title: "Mine" }), ...(options.threads ?? [])];
    const orm = drizzle(database);
    (options.moves ?? []).forEach((move, index) => {
      orm.insert(workspaceMoves).values({
        id: `move-${index}`, workspaceId: `move-workspace-${index}`, name: `Project${index}`,
        sourcePath: NodePath.join(folder, `source-${index}`), destinationPath: move.destination,
        phase: move.phase ?? "done", revision: 2, result: move.result ?? null, cleanup: "done", error: null,
        createdAt: move.createdAt, completionSequence: move.completionSequence ?? null,
        updatedAt: move.touchedAt ?? move.createdAt,
      }).run();
    });
    return new ThreadMovePreflightService(
      {
        findById: (id) => threads.find((thread) => thread.id === id) ?? null,
        listAllByWorkspace: (workspaceId) => threads.filter((thread) => thread.workspace_id === workspaceId),
      },
      { findById: (id) => (id === workspace.id ? workspace : null), listAll: () => options.projects ?? [] },
      new WorkspaceMoveStore(database),
      () => NOW,
    );
  }

  it("reports files without naming or counting them", async () => {
    NodeFS.writeFileSync(NodePath.join(folder, "quarterly-secrets.csv"), "x");
    NodeFS.writeFileSync(NodePath.join(folder, "notes.md"), "y");

    const result = await service().read("mine");

    expect(result?.hasFiles).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/quarterly-secrets|notes\.md/);
    expect(Object.keys(result ?? {}).sort()).toEqual(["deadline", "defaultLocation", "hasFiles", "otherThreadsInFolder", "suggestedName"]);
  });

  it("reports an empty or missing folder as holding no files", async () => {
    expect((await service().read("mine"))?.hasFiles).toBe(false);
    NodeFS.rmSync(folder, { recursive: true });
    expect((await service().read("mine"))?.hasFiles).toBe(false);
  });

  it("projects the deadline 7 days after now", async () => {
    expect((await service().read("mine"))?.deadline).toBe("2026-12-03T12:00:00.000Z");
  });

  it("lists the other live threads in the folder and skips deleted ones", async () => {
    const result = await service({
      threads: [
        createMockThread({ id: "fork", workspace_id: "no-project-1", title: "A fork" }),
        createMockThread({ id: "gone", workspace_id: "no-project-1", title: "Deleted", deleted_at: "2026-11-25T00:00:00.000Z" }),
        createMockThread({ id: "elsewhere", workspace_id: "project-1", title: "Elsewhere" }),
      ],
    }).read("mine");

    expect(result?.otherThreadsInFolder).toEqual({ count: 1, titles: ["A fork"] });
  });

  it("returns null for a thread that cannot move", async () => {
    expect(await service().read("missing")).toBeNull();
    expect(await service({ kind: "project" }).read("mine")).toBeNull();
  });

  it.each([
    ["2026-11-26-fix-order-search-9e5b8fb8-5b85-4fcb-b471-2f4f45d80543", "fix-order-search"],
    ["2026-11-26-9e5b8fb8-5b85-4fcb-b471-2f4f45d80543", "untitled"],
    ["2026-11-26--9e5b8fb8-5b85-4fcb-b471-2f4f45d80543", "untitled"],
  ])("suggests the slug for %s", async (folderName, suggestedName) => {
    expect((await service({ folderName }).read("mine"))?.suggestedName).toBe(suggestedName);
  });

  describe("default location", () => {
    function makeFolder(...segments: string[]): string {
      const path = NodePath.join(folder, ...segments);
      NodeFS.mkdirSync(path, { recursive: true });
      return path;
    }

    it("is absent before any move has created a project", async () => {
      expect((await service().read("mine"))?.defaultLocation).toBeUndefined();
    });

    it("is absent when the only moves failed or never finished", async () => {
      const parent = makeFolder("projects");
      const result = await service({
        moves: [
          failedMove(NodePath.join(parent, "A"), "2026-11-25T00:00:00.000Z", 1),
          { destination: NodePath.join(parent, "B"), createdAt: "2026-11-25T01:00:00.000Z", phase: "intent" },
        ],
      }).read("mine");
      expect(result?.defaultLocation).toBeUndefined();
    });

    it("is the folder that held the latest created project, not that project's own folder", async () => {
      const older = makeFolder("older");
      const latest = makeFolder("latest");
      const result = await service({
        moves: [
          createdMove(NodePath.join(older, "Oldest"), "2026-11-24T12:00:00.000Z", 1),
          createdMove(NodePath.join(latest, "Newest"), "2026-11-25T12:00:00.000Z", 2),
        ],
      }).read("mine");
      expect(result?.defaultLocation).toBe(latest);
    });

    it("remembers the move that finished last when overlapping moves finish out of order", async () => {
      const firstStarted = makeFolder("first-started");
      const firstFinished = makeFolder("first-finished");
      const result = await service({
        moves: [
          createdMove(NodePath.join(firstStarted, "Slow"), "2026-11-24T12:00:00.000Z", 2),
          createdMove(NodePath.join(firstFinished, "Fast"), "2026-11-25T12:00:00.000Z", 1),
        ],
      }).read("mine");
      expect(result?.defaultLocation).toBe(firstStarted);
    });

    it("follows the newest created project even when an older move's row was written to later", async () => {
      const older = makeFolder("older");
      const latest = makeFolder("latest");
      const result = await service({
        moves: [
          { ...createdMove(NodePath.join(older, "Oldest"), "2026-11-24T12:00:00.000Z", 1), touchedAt: "2026-11-26T11:00:00.000Z" },
          createdMove(NodePath.join(latest, "Newest"), "2026-11-25T12:00:00.000Z", 2),
        ],
      }).read("mine");
      expect(result?.defaultLocation).toBe(latest);
    });

    it("suggests the parent of the move that finished second in the same millisecond", async () => {
      const latest = makeFolder("finished-second");
      const older = makeFolder("finished-first");
      const { database } = createThreadPersistenceTestRuntime();
      const now = NOW.toISOString();
      const preflight = service({
        moves: [
          { destination: NodePath.join(latest, "Slow"), createdAt: now, phase: "intent" },
          { destination: NodePath.join(older, "Fast"), createdAt: now, phase: "intent" },
        ],
      }, database);
      const store = new WorkspaceMoveStore(database);

      store.advance("move-1", 2, {
        phase: "done", cleanup: "done", error: null, result: { status: "created", workspaceId: "move-workspace-1" },
      }, now);
      store.advance("move-0", 2, {
        phase: "done", cleanup: "done", error: null, result: { status: "created", workspaceId: "move-workspace-0" },
      }, now);

      expect((await preflight.read("mine"))?.defaultLocation).toBe(latest);
    });

    it("skips a newer move that failed and uses the latest one that created a project", async () => {
      const parent = makeFolder("projects");
      const result = await service({
        moves: [
          createdMove(NodePath.join(parent, "Good"), "2026-11-24T12:00:00.000Z", 1),
          failedMove(NodePath.join(makeFolder("elsewhere"), "Broken"), "2026-11-25T12:00:00.000Z", 2),
        ],
      }).read("mine");
      expect(result?.defaultLocation).toBe(parent);
    });

    it("is absent when that folder no longer exists", async () => {
      const result = await service({
        moves: [createdMove(NodePath.join(folder, "deleted", "Project"), "2026-11-25T12:00:00.000Z", 1)],
      }).read("mine");
      expect(result?.defaultLocation).toBeUndefined();
    });

    it("is absent when that folder is now a project", async () => {
      const parent = makeFolder("projects");
      const result = await service({
        moves: [createdMove(NodePath.join(parent, "Project"), "2026-11-25T12:00:00.000Z", 1)],
        projects: [createMockWorkspace({ path: parent })],
      }).read("mine");
      expect(result?.defaultLocation).toBeUndefined();
    });

    it("is absent when that folder is inside a project", async () => {
      const project = makeFolder("repo");
      const inside = makeFolder("repo", "packages");
      const result = await service({
        moves: [createdMove(NodePath.join(inside, "Project"), "2026-11-25T12:00:00.000Z", 1)],
        projects: [createMockWorkspace({ path: project })],
      }).read("mine");
      expect(result?.defaultLocation).toBeUndefined();
    });

    it("does not fall back to an older move when the latest one no longer qualifies", async () => {
      const older = makeFolder("older");
      const result = await service({
        moves: [
          createdMove(NodePath.join(older, "Oldest"), "2026-11-24T12:00:00.000Z", 1),
          createdMove(NodePath.join(folder, "deleted", "Newest"), "2026-11-25T12:00:00.000Z", 2),
        ],
      }).read("mine");
      expect(result?.defaultLocation).toBeUndefined();
    });

    it("is absent when the remembered folder links into a project", async () => {
      const project = makeFolder("repo");
      const inside = makeFolder("repo", "packages");
      const parent = NodePath.join(folder, "remembered");
      NodeFS.symlinkSync(inside, parent, process.platform === "win32" ? "junction" : "dir");
      const result = await service({
        moves: [createdMove(NodePath.join(parent, "Project"), "2026-11-25T12:00:00.000Z", 1)],
        projects: [createMockWorkspace({ path: project })],
      }).read("mine");
      expect(result?.defaultLocation).toBeUndefined();
    });

    it("is absent when a project path links to an ancestor of the remembered folder", async () => {
      const project = makeFolder("repo");
      const parent = makeFolder("repo", "packages");
      const projectLink = NodePath.join(folder, "repo-link");
      NodeFS.symlinkSync(project, projectLink, process.platform === "win32" ? "junction" : "dir");
      const result = await service({
        moves: [createdMove(NodePath.join(parent, "Project"), "2026-11-25T12:00:00.000Z", 1)],
        projects: [createMockWorkspace({ path: projectLink })],
      }).read("mine");
      expect(result?.defaultLocation).toBeUndefined();
    });

    it("is offered when a project only shares a name prefix with the folder", async () => {
      const parent = makeFolder("code-old");
      const result = await service({
        moves: [createdMove(NodePath.join(parent, "Project"), "2026-11-25T12:00:00.000Z", 1)],
        projects: [createMockWorkspace({ path: NodePath.join(folder, "code") })],
      }).read("mine");
      expect(result?.defaultLocation).toBe(parent);
    });

    it.runIf(process.platform === "win32")("treats a differently cased project path as the same folder on Windows", async () => {
      const parent = makeFolder("Projects");
      const result = await service({
        moves: [createdMove(NodePath.join(parent, "Project"), "2026-11-25T12:00:00.000Z", 1)],
        projects: [createMockWorkspace({ path: parent.toLowerCase() })],
      }).read("mine");
      expect(result?.defaultLocation).toBeUndefined();
    });
  });
});

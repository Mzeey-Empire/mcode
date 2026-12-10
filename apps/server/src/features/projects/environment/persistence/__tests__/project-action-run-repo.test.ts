import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "bun:sqlite";
import type { WorkspaceEnvironmentActionRun } from "@mcode/contracts/models/workspace-environment";
import { openMemoryDatabase } from "../../../../../runtime/persistence/sqlite/database.js";
import { ThreadStore } from "../../../../thread-control/persistence/thread-store.js";
import { WorkspaceStore } from "../../../persistence/workspace-store.js";
import { ProjectActionRunStore } from "../project-action-run-store.js";

const RETAINED_ACTION_RUNS_PER_THREAD = 256;

function run(
  threadId: string,
  workspaceId: string,
  actionId: string,
  index: number,
  status: "running" | "completed" = "completed",
): WorkspaceEnvironmentActionRun {
  const timestamp = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
  return {
    threadId,
    workspaceId,
    actionId,
    runId: `run-${index}`,
    revision: 1,
    terminalSessionId: status === "running" ? `terminal-${index}` : null,
    trigger: "manual",
    port: null,
    actionName: `Deleted action ${index}`,
    status,
    snapshot: {
      platform: "windows",
      script: "bun run build",
      checkoutPath: "C:\\repo",
      terminal: null,
      environmentNames: [],
    },
    createdAt: timestamp,
    startedAt: timestamp,
    finishedAt: status === "running" ? null : timestamp,
    exitCode: status === "running" ? null : 0,
  };
}

describe("ProjectActionRunStore retention", () => {
  let db: Database;
  let repo: ProjectActionRunStore;
  let threadId: string;
  let workspaceId: string;

  beforeEach(() => {
    db = openMemoryDatabase();
    const workspace = new WorkspaceStore(db).create("Action retention", "C:\\repo");
    const thread = new ThreadStore(db).create(workspace.id, "Thread", "direct", "main");
    repo = new ProjectActionRunStore(db);
    threadId = thread.id;
    workspaceId = workspace.id;
  });

  afterEach(() => {
    db.close();
  });

  it.each(["manual", "startup"] as const)("round-trips a %s run without transcript columns", (trigger) => {
    const original = { ...run(threadId, workspaceId, "build", 0), trigger };
    repo.replace(original);

    expect(repo.get(threadId, "build")).toEqual(original);
    expect(db.prepare("SELECT trigger, exit_code FROM project_action_runs WHERE thread_id = ? AND action_id = ?")
      .get(threadId, "build")).toEqual({ trigger, exit_code: 0 });
    expect(db.prepare("SELECT name FROM pragma_table_info('project_action_runs') WHERE name LIKE 'transcript%'")
      .all()).toEqual([]);
  });

  it("persists run triggers and clears terminal identity during startup recovery", () => {
    repo.replace(run(threadId, workspaceId, "manual", 0, "running"));
    repo.replace({ ...run(threadId, workspaceId, "startup", 1, "running"), trigger: "startup" });
    const recovered = repo.interruptRunning("2026-01-02T00:00:00.000Z");
    expect(recovered.map(({ actionId, trigger, status, terminalSessionId }) => ({
      actionId, trigger, status, terminalSessionId,
    }))).toEqual([
      { actionId: "manual", trigger: "manual", status: "interrupted", terminalSessionId: null },
      { actionId: "startup", trigger: "startup", status: "interrupted", terminalSessionId: null },
    ]);
    expect(repo.get(threadId, "startup")).toMatchObject({ trigger: "startup", terminalSessionId: null });
  });

  it("retains terminal run sequences across reads and clears them when an older build replaces a slot", () => {
    const original = { ...run(threadId, workspaceId, "web", 0, "running"), runSeq: 0 };
    repo.replace(original);
    expect(repo.get(threadId, "web")).toEqual(original);

    const updated = { ...original, revision: 2, runSeq: 3 };
    expect(repo.updateIfCurrent(updated)).toBe(true);
    expect(repo.list(threadId)).toEqual([updated]);

    const replacement = run(threadId, workspaceId, "web", 1, "running");
    repo.replace(replacement);
    expect(repo.get(threadId, "web")).toEqual(replacement);
  });

  it("persists confirmed ports, prevents stale reachability writes and retains history on recovery", () => {
    const original = run(threadId, workspaceId, "web", 0, "running");
    repo.replace(original);
    const port = { runId: original.runId, host: "localhost" as const, port: 5173, url: "http://localhost:5173/", reachable: true, detectedAt: "2026-01-01T00:00:01.000Z" };
    expect(repo.updateIfCurrent({ ...original, revision: 2, port })).toBe(true);
    expect(db.prepare("SELECT json_extract(port_json, '$.port') AS port, json_extract(port_json, '$.reachable') AS reachable FROM project_action_runs WHERE action_id = ?").get("web"))
      .toEqual({ port: 5173, reachable: 1 });
    expect(repo.get(threadId, "web")?.port).toEqual({ runId: "run-0", host: "localhost", port: 5173, url: "http://localhost:5173/", reachable: true, detectedAt: "2026-01-01T00:00:01.000Z" });
    repo.interruptRunning("2026-01-02T00:00:00.000Z");
    expect(repo.updateIfCurrent({ ...original, revision: 2, port })).toBe(false);
    expect(repo.get(threadId, "web")).toMatchObject({ status: "interrupted", revision: 3, port: { runId: "run-0", port: 5173, reachable: false } });
    repo.replace({ ...original, runId: "run-new", port: { ...port, reachable: false } });
    expect(repo.list(threadId)[0]).toMatchObject({ runId: "run-new", port: { runId: "run-0", reachable: false } });
  });

  it.each(["{broken", '{"port":5173}', "null"])("keeps a retained run readable with corrupt port JSON %s", (json) => {
    repo.replace(run(threadId, workspaceId, "web", 0));
    db.prepare("UPDATE project_action_runs SET port_json = ? WHERE action_id = ?").run(json, "web");
    expect(repo.list(threadId).map((retained) => ({ actionId: retained.actionId, port: retained.port })))
      .toEqual([{ actionId: "web", port: null }]);
  });

  it("defaults a pre-trigger insert to manual through the migrated database", () => {
    const original = run(threadId, workspaceId, "old", 0);
    db.prepare(`INSERT INTO project_action_runs
      (thread_id, workspace_id, action_id, run_id, revision, action_name, status,
       snapshot_json, created_at, started_at, finished_at, exit_code)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      threadId, workspaceId, original.actionId, original.runId, original.revision,
      original.actionName, original.status, JSON.stringify(original.snapshot),
      original.createdAt, original.startedAt, original.finishedAt, original.exitCode,
    );
    expect(repo.get(threadId, "old")).toEqual(original);
  });

  it("clears terminal identities from every retained status without changing completed results", () => {
    const retained: WorkspaceEnvironmentActionRun[] = [
      { ...run(threadId, workspaceId, "completed", 0), terminalSessionId: "completed-terminal" },
      { ...run(threadId, workspaceId, "failed", 1), status: "failed", exitCode: 2, terminalSessionId: "failed-terminal" },
      { ...run(threadId, workspaceId, "interrupted", 2), status: "interrupted", exitCode: null, terminalSessionId: "interrupted-terminal" },
      { ...run(threadId, workspaceId, "unavailable", 3), status: "unavailable", startedAt: null, exitCode: null, terminalSessionId: "unavailable-terminal" },
      { ...run(threadId, workspaceId, "approval", 4), status: "awaiting-approval", startedAt: null, finishedAt: null, exitCode: null,
        terminalSessionId: "approval-terminal", snapshot: { ...run(threadId, workspaceId, "approval", 4).snapshot,
          approval: { target: { kind: "action", actionId: "approval" }, fingerprint: "a".repeat(64) } } },
    ];
    for (const candidate of retained) repo.replace(candidate);
    expect(repo.interruptRunning("2026-01-02T00:00:00.000Z")).toHaveLength(5);
    for (const candidate of retained) {
      expect(repo.get(threadId, candidate.actionId)).toEqual({ ...candidate, revision: 2, terminalSessionId: null });
    }
    expect(repo.interruptRunning("2026-01-03T00:00:00.000Z")).toEqual([]);
  });

  it("keeps the newest bounded deleted Action slots using an independent retention oracle", () => {
    const submitted = Array.from({ length: RETAINED_ACTION_RUNS_PER_THREAD + 1 }, (_, index) =>
      run(threadId, workspaceId, `deleted-${index.toString().padStart(3, "0")}`, index),
    );
    for (const candidate of submitted) repo.replace(candidate);

    const expected = [...submitted]
      .sort((left, right) =>
        right.createdAt.localeCompare(left.createdAt) || right.actionId.localeCompare(left.actionId),
      )
      .slice(0, RETAINED_ACTION_RUNS_PER_THREAD)
      .map((candidate) => candidate.actionId);
    const retained = repo.list(threadId);

    expect(retained.map((candidate) => candidate.actionId)).toEqual(expected);
    expect(retained).toHaveLength(RETAINED_ACTION_RUNS_PER_THREAD);
    expect(retained.every((candidate) => candidate.actionName.startsWith("Deleted action"))).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS count FROM project_action_runs WHERE thread_id = ?")
      .get(threadId)).toEqual({ count: RETAINED_ACTION_RUNS_PER_THREAD });
  });

  it("keeps a running slot through finalized retention and preserves its final result", () => {
    const active = run(threadId, workspaceId, "active", 0, "running");
    const finalized = Array.from({ length: RETAINED_ACTION_RUNS_PER_THREAD + 1 }, (_, index) =>
      run(threadId, workspaceId, `deleted-${(index + 1).toString().padStart(3, "0")}`, index + 1),
    );
    repo.replace(active);
    for (const candidate of finalized) repo.replace(candidate);

    expect(repo.get(threadId, active.actionId)).toMatchObject({ status: "running" });
    const finalizedActive = {
      ...active,
      revision: 2,
      status: "completed" as const,
      finishedAt: "2026-01-01T00:00:00.000Z",
      exitCode: 0,
    };
    expect(repo.updateIfCurrent(finalizedActive)).toBe(true);

    const expectedFinalized = [...finalized]
      .sort((left, right) =>
        right.createdAt.localeCompare(left.createdAt) || right.actionId.localeCompare(left.actionId),
      )
      .slice(0, RETAINED_ACTION_RUNS_PER_THREAD - 1)
      .map((candidate) => candidate.actionId);
    const retained = repo.list(threadId);

    expect(retained.map((candidate) => candidate.actionId)).toEqual([...expectedFinalized, active.actionId]);
    expect(retained).toHaveLength(RETAINED_ACTION_RUNS_PER_THREAD);
    expect(repo.get(threadId, active.actionId)).toMatchObject({
      runId: active.runId,
      status: "completed",
      revision: 2,
    });
  });
});

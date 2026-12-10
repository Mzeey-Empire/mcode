import { logger } from "@mcode/shared";
import type { Database } from "bun:sqlite";
import type { ThreadStartup } from "@mcode/contracts/thread-startup";
import type { WorkspaceEnvironmentActionRun } from "@mcode/contracts/models/workspace-environment";
import type { MessageRepo } from "../../agents/conversation/persistence/message-repo.js";
import type { CanonicalAcceptedProgress } from "../../agents/canonical/canonical-accepted-progress.js";
import type { ThreadStartupService } from "../../thread-startup/thread-startup-service.js";
import { TerminalPlainTextDecoder } from "../../terminal/output/terminal-plain-text.js";
import type { ProjectActionService } from "./project-action-service.js";

/** Records released startup commands that fail after the first turn was admitted. */
export class ActionStopNoteRecorder {
  private readonly tails = new Map<string, RunTail>();
  private readonly unsubscribe: (() => void)[];
  private work = Promise.resolve();

  constructor(private readonly options: {
    database: Database;
    actions: Pick<ProjectActionService, "onUpdate" | "onCommandOutput">;
    startups: Pick<ThreadStartupService, "findByThreadId">;
    messages: Pick<MessageRepo, "createActionStop" | "findById">;
    progress: Pick<CanonicalAcceptedProgress, "publishActionStop">;
  }) {
    this.unsubscribe = [
      options.actions.onCommandOutput((run, bytes) => {
        if (run.trigger !== "startup" && !hasReleasedRun(this.options.startups.findByThreadId(run.threadId), run)) return;
        const tail = this.tails.get(run.runId) ?? new RunTail();
        this.tails.set(run.runId, tail);
        tail.write(bytes);
      }),
      options.actions.onUpdate(({ run }) => {
        if (run.status === "running" || run.status === "awaiting-approval") return;
        const tail = this.tails.get(run.runId);
        this.tails.delete(run.runId);
        try {
          if (!this.wasReleasedBeforeTurn(run)) return;
        } catch (error) {
          logger.error("Action stop eligibility lookup failed", { runId: run.runId, error });
          return;
        }
        this.work = this.work.then(() => this.record(run, tail)).catch((error: unknown) => {
          logger.error("Action stop note recording failed", { runId: run.runId, error });
        });
      }),
    ];
  }

  /** Drain accepted updates, then release subscriptions and retained output. */
  async stop(): Promise<void> {
    for (const unsubscribe of this.unsubscribe) unsubscribe();
    await this.work;
    this.tails.clear();
  }

  private async record(run: WorkspaceEnvironmentActionRun, output: RunTail | undefined): Promise<void> {
    if (run.status !== "failed" || run.exitCode === null || run.exitCode === 0) return;
    if (!run.startedAt || !run.finishedAt) return;
    if (this.options.messages.findById(`action-stop:${run.runId}`)) return;
    const evidence = output ?? new RunTail();
    const message = await this.options.messages.createActionStop(run.threadId, {
      actionId: run.actionId, actionName: run.actionName, runId: run.runId,
      exitCode: run.exitCode, startedAt: run.startedAt, stoppedAt: run.finishedAt,
      causeLine: evidence.causeLine, tail: evidence.text, dismissedAt: null,
    });
    this.options.progress.publishActionStop(message);
  }

  private wasReleasedBeforeTurn(run: WorkspaceEnvironmentActionRun): boolean {
    if (!run.finishedAt) return false;
    const firstTurn = this.options.database.query<{ started_at: string }, [string]>(
      "SELECT started_at FROM canonical_agent_turns WHERE thread_id = ? AND started_at IS NOT NULL ORDER BY created_at LIMIT 1",
    ).get(run.threadId);
    if (!firstTurn || Date.parse(firstTurn.started_at) >= Date.parse(run.finishedAt)) return false;
    return hasReleasedRun(this.options.startups.findByThreadId(run.threadId), run);
  }
}

function hasReleasedRun(startup: ThreadStartup | null, run: WorkspaceEnvironmentActionRun): boolean {
  const setup = startup?.steps.find((step) => step.phase === "setup");
  if (setup?.state !== "completed" || setup.detail?.phase !== "setup") return false;
  // Setup retains the original run ID; runs started after its release inherit that slot's eligibility.
  const isSuccessor = run.startedAt !== null && setup.endedAt !== undefined
    && Date.parse(run.startedAt) >= Date.parse(setup.endedAt);
  // A failed run can only have reached ready while running through the release gate.
  return setup.detail.actions?.some((entry) => entry.actionId === run.actionId
    && (entry.outcome === "ready" || entry.outcome === "skipped")
    && (entry.runId === run.runId ? run.trigger === "startup" : isSuccessor && Boolean(entry.runId))) ?? false;
}

class RunTail {
  private readonly decoder = new TerminalPlainTextDecoder();
  private lines: string[] = [];
  private currentLine = "";
  causeLine = "";

  get text(): string {
    const lines = this.currentLine ? [...this.lines, this.currentLine] : this.lines;
    return lines.slice(-40).join("\n").slice(-4_000);
  }

  write(bytes: Uint8Array): void {
    const decoded = this.decoder.write(bytes);
    const completed = decoded.completedLines.map(stripControls);
    const currentLine = stripControls(decoded.currentLine);
    this.currentLine = currentLine.slice(-4_000);
    for (const line of [...completed, currentLine]) {
      if (line.trim()) this.causeLine = line.trim().slice(0, 512);
    }
    this.lines = [...this.lines, ...completed].slice(-40).join("\n").slice(-4_000).split("\n");
  }
}

function stripControls(line: string): string {
  return line.replace(/[\x00-\x1f\x7f-\x9f]/gu, "");
}

import type { StdioSpawnRequest, StdioChild } from "../../host-ports.js";
import * as NodeStream from "node:stream";
import type { Query, SpawnOptions, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { Data, Effect } from "effect";
import type { ProviderProcessPort } from "../../host-ports.js";
import { logger } from "@mcode/shared";
import { diag } from "@mcode/shared/diagnostics";
import { ProcessCommandError } from "@mcode/shared/node/process-command-error";

/** A failed SDK query acquisition or operation, retaining the facade's original cause. */
export class ClaudeQueryFailed extends Data.TaggedError("ClaudeQueryFailed")<{
  readonly cause: unknown;
  readonly operation: string;
}> {
  readonly provider = "claude" as const;

  constructor(input: { readonly cause: unknown; readonly operation?: string }) {
    super({ ...input, operation: input.operation ?? "query" });
  }
}

/** Resources retained by one query, including its synchronous SDK spawn hook. */
export interface ClaudeProcessResources {
  readonly outputRelease: AbortController;
}

/** Acquires captured process ownership before the SDK can invoke its synchronous spawn hook. */
export const acquireClaudeProcess = (create: (resources: ClaudeProcessResources) => ClaudeOwnedProcess) =>
  Effect.acquireRelease(Effect.sync(() => create({
    outputRelease: new AbortController(),
  })), (owned) => Effect.promise(() => owned.retire()));

/** Owns one SDK query and its input without changing the SDK's synchronous API. */
export const acquireClaudeQuery = (create: () => Query, closeInput: () => void) =>
  Effect.acquireRelease(Effect.try({
    try: () => {
      const query = create();
      let closed = false;
      return { query, close: () => {
        if (closed) return;
        closeInput();
        query.close();
        closed = true;
      } };
    },
    catch: (cause) => new ClaudeQueryFailed({ cause }),
  }), (resource) => Effect.sync(resource.close));

/** Captures only the process created for one SDK query, including a late spawn. */
export class ClaudeOwnedProcess {
  private retired = false;
  private readonly processes = new Map<number, SpawnedProcess>();
  private readonly retirements = new Set<Promise<void>>();
  private readonly cleanups = new Set<() => void>();

  constructor(
    private readonly port: ProviderProcessPort,
    private readonly description: string,
    private readonly stderr: (chunk: string) => void,
    private readonly threadId: string | undefined,
    private readonly waitForOutputCapacity: (signal: AbortSignal) => Promise<void>,
    private readonly resources: ClaudeProcessResources,
  ) {}

  /** SDK transport callback preserving its forwarded cancellation signal and pipes. */
  spawn = (options: SpawnOptions): SpawnedProcess => {
    let purpose: StdioSpawnRequest["purpose"] = "completion";
    if (this.threadId !== undefined) purpose = "session";
    else if (this.description === "Claude model discovery") purpose = "models";
    const child: StdioChild = this.port.spawnStdio({
      ...options, provider: "claude", purpose, threadId: this.threadId,
    });
    child.stderr.setEncoding("utf8");
    const onStderr = (chunk: string) => this.stderr(chunk);
    child.stderr.on("data", onStderr);
    this.cleanups.add(() => { child.stderr.off("data", onStderr); });
    if (child.pid !== undefined) {
      const pid = child.pid;
      if (this.threadId !== undefined) {
        const th = this.threadId;
        diag.emit("claude.process", { th }, () => ({ step: "spawned", pid }));
        const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
          diag.emit("claude.process", { th }, () => ({ step: "exited", pid, code, signal }));
        };
        child.once("exit", onExit);
        this.cleanups.add(() => { child.off("exit", onExit); });
      }
      this.processes.set(child.pid, child);
      try {
        this.port.attach(child.pid, this.description);
      } catch (error) {
        this.retired = true;
        this.terminate(child.pid, child);
        throw error;
      }
      if (this.retired) this.terminate(child.pid, child);
    }
    const wait = this.waitForOutputCapacity;
    const signal = this.resources.outputRelease.signal;
    const source = child.stdout;
    // The SDK reads stdout eagerly into its own queue, so its iterator cannot hold the pipe.
    const stdout = NodeStream.Readable.from((async function* () {
      for await (const chunk of source) {
        await wait(signal);
        yield chunk;
      }
    })(), { highWaterMark: 1, objectMode: false });
    if (child.pid === undefined) {
      // Replay owns no native PID, but its pending output must retire with this query.
      const kill = () => { child.kill("SIGTERM"); };
      signal.addEventListener("abort", kill, { once: true });
      this.cleanups.add(() => signal.removeEventListener("abort", kill));
      if (this.retired || signal.aborted) kill();
    }
    const releaseOutput = () => this.releaseOutput();
    child.once("exit", releaseOutput);
    this.cleanups.add(() => { child.off("exit", releaseOutput); stdout.destroy(); });
    return Object.assign(child, { stdout });
  };

  /** Releases held pipe reads before native shutdown. */
  releaseOutput(): void { this.resources.outputRelease.abort(); }

  /** Retires captured processes and also fences callbacks that arrive afterward. */
  async retire(): Promise<void> {
    this.releaseOutput();
    this.retired = true;
    for (const [pid, child] of this.processes) this.terminate(pid, child);
    await Promise.all(this.retirements);
    this.cleanupResources();
  }

  private cleanupResources(): void {
    for (const cleanup of this.cleanups) cleanup();
    this.cleanups.clear();
  }

  private terminate(pid: number, child: SpawnedProcess): void {
    if (!this.processes.delete(pid) || child.exitCode !== null || child.signalCode != null) return;
    if (this.threadId !== undefined) {
      diag.emit("claude.process", { th: this.threadId }, () => ({ step: "terminating", pid }));
    }
    const task = this.port.terminateTree(pid);
    this.retirements.add(task);
    void task.then(
      () => {
        this.retirements.delete(task);
        if (this.threadId !== undefined) {
          diag.emit("claude.process", { th: this.threadId }, () => ({ step: "terminated", pid, ok: true }));
        }
        // A synchronous SDK spawn can arrive after its query scope has already closed.
        if (this.retired && this.processes.size === 0 && this.retirements.size === 0) this.cleanupResources();
      },
      (error: unknown) => {
        this.retirements.delete(task);
        if (this.threadId !== undefined) {
          diag.emit("claude.process", { th: this.threadId }, () => ({ step: "terminated", pid, ok: false }));
        }
        this.processes.set(pid, child);
        logger.error("Claude owned process retirement failed", {
          pid,
          ...(ProcessCommandError.logFields(error) ?? { error: String(error) }),
        });
      },
    );
  }
}

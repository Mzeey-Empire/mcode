/** @internal Runs one Cursor CLI stream-JSON turn. */

import * as NodeChildProcess from "node:child_process";
import { logger } from "@mcode/shared";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { Data, Deferred, Effect, Result } from "effect";
import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import type { ProviderHostPorts } from "../../../host-ports.js";
import { CursorStreamJsonParser } from "./cursor-stream-json-parser.js";
import {
  createCursorStreamAccumulator,
  mapCursorStreamEvent,
  resolveCursorAssistantMessageContent,
} from "./cursor-stream-event-mapper.js";
import type { CursorTodoSnapshot } from "../events/cursor-todo-snapshot.js";
import type { CursorStreamEvent } from "./cursor-stream-json-types.js";

/** Represents the process-spawn operation used by the runner. */
export type SpawnLike = (
  command: string,
  args: readonly string[],
  options: NodeChildProcess.SpawnOptions,
) => NodeChildProcess.ChildProcess;

/** Supplies process dependencies for the runner. */
export interface CursorTurnRunnerDeps {
  spawn: SpawnLike;
}

/** Describes one Cursor CLI turn. */
export interface CursorTurnRunnerOptions {
  cliPath: string;
  prompt: string;
  cwd: string;
  threadId: string;
  model?: string;
  permissionMode: "default" | "full";
  chatId: string | null;
  platform: NodeJS.Platform;
  env?: Record<string, string>;
  effect?: ProviderHostPorts["effect"];
}

// Match the shortest provider graceful stop: codex-app-server.ts terminatePosixChild.
const CURSOR_TURN_STOP_GRACE_MS = 3_000;

class CursorProcessFailure extends Data.TaggedError("CursorProcessFailure")<{
  readonly cause: unknown;
}> {}

/** Describes the result of one completed Cursor CLI turn. */
export interface CursorTurnResult {
  chatId: string | null;
  assistantText: string;
  assistantMessageContent: string;
  resultSubtype: string;
}

/** Builds CLI arguments for one stream-print turn. */
export function buildCursorTurnArgs(opts: {
  model?: string;
  permissionMode: "default" | "full";
  chatId: string | null;
  platform: NodeJS.Platform;
}): string[] {
  const args: string[] = [
    "--print",
    "--output-format",
    "stream-json",
    "--stream-partial-output",
  ];
  // Stream-print mode cannot request approval. Default mode relies on the
  // Cursor sandbox, while Windows uses Cursor's allowlist because its OS
  // sandbox is unsupported. Explicit flags prevent user config from changing policy.
  if (opts.permissionMode === "full") {
    args.push("--force");
    args.push("--sandbox", "disabled");
  } else {
    args.push("--trust");
    const supervisedSandboxAvailable = opts.platform === "darwin" || opts.platform === "linux";
    args.push("--sandbox", supervisedSandboxAvailable ? "enabled" : "disabled");
  }
  if (opts.model && opts.model.length > 0) {
    args.push("--model", opts.model);
  }
  if (opts.chatId) {
    args.push("--resume", opts.chatId);
  }
  return args;
}

/** Runs one Cursor CLI turn and maps its stream events. */
export async function runCursorTurn(
  options: CursorTurnRunnerOptions,
  onEvent: (event: AgentEvent) => void,
  todoSnapshot: CursorTodoSnapshot,
  abortSignal?: AbortSignal,
  deps: CursorTurnRunnerDeps = { spawn: NodeChildProcess.spawn },
): Promise<CursorTurnResult> {
  const args = buildCursorTurnArgs({
    model: options.model,
    permissionMode: options.permissionMode,
    chatId: options.chatId,
    platform: options.platform,
  });

  const runner = options.effect?.runner ?? { run: runBoundary, start: startBoundary };
  const program = Effect.gen(function* () {
    if (abortSignal?.aborted) {
      return yield* Effect.fail(new CursorProcessFailure({ cause: new Error("Cursor turn aborted") }));
    }
    const result = yield* Deferred.make<CursorTurnResult, CursorProcessFailure>();
    const exited = yield* Deferred.make<void>();
    const resource = yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          const child = deps.spawn(options.cliPath, args, {
            stdio: ["pipe", "pipe", "pipe"],
            shell: options.platform === "win32",
            windowsHide: true,
            cwd: options.cwd,
            env: options.env ?? processEnvironmentSnapshot(),
          });

          const acc = createCursorStreamAccumulator();
          const parser = new CursorStreamJsonParser();
          let resultSubtype: string | null = null;
          let stderrBuffer = "";
          let hasExited = false;
          const fail = (cause: unknown): void => {
            Deferred.doneUnsafe(result, Effect.fail(new CursorProcessFailure({ cause })));
          };

          const processEvents = (events: CursorStreamEvent[]): void => {
            for (const event of events) {
              if (
                event.type === "result" &&
                typeof (event as { subtype?: unknown }).subtype === "string"
              ) {
                resultSubtype = (event as { subtype: string }).subtype;
              }
              const mapped = mapCursorStreamEvent(event, options.threadId, acc, todoSnapshot);
              for (const m of mapped) onEvent(m);
            }
          };

          const onError = (err: Error): void => {
            // A failed spawn has no process to stop, so release must not wait out the stop grace.
            if (child.pid === undefined) {
              hasExited = true;
              Deferred.doneUnsafe(exited, Effect.void);
            }
            fail(new Error(`Failed to spawn cursor-agent: ${err.message}`));
          };

          const onStdout = (chunk: Buffer | string): void => {
            const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
            processEvents(parser.feed(text));
          };

          const onStdoutEnd = (): void => {
            processEvents(parser.flush());
          };

          const onStderr = (chunk: Buffer | string): void => {
            const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
            stderrBuffer += text;
            // Bound the buffer so a chatty stderr can't OOM us.
            if (stderrBuffer.length > 8192) stderrBuffer = stderrBuffer.slice(-8192);
          };

          const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
            hasExited = true;
            Deferred.doneUnsafe(exited, Effect.void);
            processEvents(parser.flush());
            if (resultSubtype != null) {
              Deferred.doneUnsafe(result, Effect.succeed({
                chatId: acc.chatId,
                assistantText: acc.assistantText,
                assistantMessageContent: resolveCursorAssistantMessageContent(acc),
                resultSubtype,
              }));
              return;
            }
            const codeStr = code != null ? `exit code ${code}` : `signal ${signal}`;
            const stderrTrim = stderrBuffer.trim();
            const message = stderrTrim
              ? `cursor-agent ${codeStr}: ${stderrTrim}`
              : `cursor-agent ${codeStr}`;
            fail(new Error(message));
          };

          const kill = (signal: NodeJS.Signals): void => {
            try {
              child.kill(signal);
            } catch (e) {
              logger.warn("Cursor runner kill failed", { error: String(e) });
            }
          };
          const onAbort = (): void => fail(new Error("Cursor turn aborted"));
          // An early CLI exit can close stdin first; ignore EPIPE while the child is owned.
          const onStdinError = (): void => {};
          child.once("error", onError);
          child.once("exit", onExit);
          child.stdout?.on("data", onStdout);
          child.stdout?.on("end", onStdoutEnd);
          child.stderr?.on("data", onStderr);
          child.stdin?.on("error", onStdinError);
          abortSignal?.addEventListener("abort", onAbort, { once: true });
          if (abortSignal?.aborted) onAbort();

          return {
            child,
            release: Effect.gen(function* () {
              if (!hasExited) {
                yield* Effect.sync(() => kill("SIGTERM"));
                yield* Deferred.await(exited).pipe(Effect.timeoutOrElse({
                  duration: CURSOR_TURN_STOP_GRACE_MS,
                  orElse: () => Effect.sync(() => kill("SIGKILL")),
                }));
              }
              yield* Effect.sync(() => {
                child.off("error", onError);
                child.off("exit", onExit);
                child.stdout?.off("data", onStdout);
                child.stdout?.off("end", onStdoutEnd);
                child.stderr?.off("data", onStderr);
                child.stdin?.off("error", onStdinError);
                abortSignal?.removeEventListener("abort", onAbort);
              });
            }),
          };
        },
        catch: (cause) => new CursorProcessFailure({ cause }),
      }),
      (resource) => resource.release,
    );

    // Use stdin so prompt text does not cross shell parsing on Windows.
    yield* Effect.try({
      try: () => {
        const stdin = resource.child.stdin;
        if (stdin) {
          stdin.write(options.prompt);
          stdin.end();
        }
      },
      catch: (cause) => new CursorProcessFailure({ cause }),
    });
    return yield* Deferred.await(result);
  });
  const result = await runner.run(Effect.result(Effect.scoped(program)));
  if (Result.isFailure(result)) throw result.failure.cause;
  return result.success;
}

function processEnvironmentSnapshot(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

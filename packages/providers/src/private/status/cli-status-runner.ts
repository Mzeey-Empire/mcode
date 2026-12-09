import * as NodePath from "node:path";
import { runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Data, Effect, Fiber, type Scope } from "effect";
import which from "which";
import type { ProviderProcessRunner } from "../../host-ports.js";
import { isSemver } from "../../version-policy.js";

/** What one CLI status command did. `failed` covers a missing binary, timeout, crash, or rejected path. */
export type CliStatusOutcome =
  | { kind: "exited"; code: number; output: string }
  | { kind: "failed" };

/** Runs one fixed status command against a provider CLI. Tests replace it with a stub. */
export type CliStatusRunner = (binary: string, args: readonly string[]) => Promise<CliStatusOutcome>;

/** Options for {@link createCliStatusRunner}. */
export interface CliStatusRunnerOptions {
  runProcess: ProviderProcessRunner;
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  timeoutMs?: number;
  runner?: BoundaryRunner<never>;
  scope?: Scope.Scope;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const SHELL_METACHAR_RE = /[;&|`$(){}!<>"'%^\n\r]/;
const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");

class CliTimedOut extends Data.TaggedError("CliTimedOut") {}
class CliOutputTooLarge extends Data.TaggedError("CliOutputTooLarge") {}
class CliNotFound extends Data.TaggedError("CliNotFound") {}
class CliSpawnFailed extends Data.TaggedError("CliSpawnFailed")<{
  readonly cause: unknown;
}> {}

type CliFailure = CliTimedOut | CliOutputTooLarge | CliNotFound | CliSpawnFailed;

/**
 * Creates a runner that resolves the binary on PATH and runs it without a
 * shell, a short timeout, and bounded output. Output never leaves the
 * process except as the parsed sign-in state, because it can hold emails.
 */
export function createCliStatusRunner(options: CliStatusRunnerOptions): CliStatusRunner {
  return (binary, args) => {
    const program = Effect.gen(function* () {
      const resolved = yield* Effect.tryPromise({
        try: () => resolveCliStatusBinary(binary, options.env),
        catch: (cause) => new CliSpawnFailed({ cause }),
      });
      if (!resolved) return yield* Effect.fail(new CliNotFound());
      const shell = needsWindowsShim(resolved, options.platform);
      if (shell && SHELL_METACHAR_RE.test(resolved)) {
        return yield* Effect.fail(new CliSpawnFailed({ cause: new Error("Unsafe CLI shim path") }));
      }
      if (!shell) return yield* execStatus(resolved, args, false, options);
      // One prebuilt command line, because Node deprecates passing args alongside `shell: true` (DEP0190).
      return yield* execStatus([`"${resolved}"`, ...args].join(" "), [], true, options);
    }).pipe(Effect.catch(() => Effect.succeed<CliStatusOutcome>({ kind: "failed" })));
    const scope = options.scope;
    const owned = scope ? Effect.withFiber((fiber) => {
      Fiber.runIn(fiber, scope);
      return program;
    }) : program;
    return options.runner ? options.runner.run(owned) : runBoundary(owned);
  };
}

/** Resolves the same configured command and PATH used by status probes, without resolving away npm shims. */
export async function resolveCliStatusBinary(
  binary: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  if (NodePath.isAbsolute(binary)) return binary;
  const path = env.PATH ?? env.Path;
  return await which(binary, { nothrow: true, ...(path ? { path } : {}) });
}

/** Reads a version token from a bounded adapter probe; unknown output stays unknown. */
export async function readCliStatusVersion(run: CliStatusRunner, binary: string): Promise<string | null> {
  const result = await run(binary, ["--version"]);
  if (result.kind !== "exited" || result.code !== 0) return null;
  return result.output.trim().split(/\s+/).find(isSemver) ?? null;
}

/**
 * npm installs Windows CLIs as `.cmd` shims, which Node can only start through
 * cmd.exe. The arguments are fixed adapter constants and the path is rejected
 * when it holds shell metacharacters, so the shell sees no caller input. The
 * path is quoted so installs under "Program Files" still start.
 */
function needsWindowsShim(resolved: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" && /\.(cmd|bat)$/i.test(resolved);
}

function execStatus(
  file: string,
  args: readonly string[],
  shell: boolean,
  options: CliStatusRunnerOptions,
): Effect.Effect<CliStatusOutcome, CliFailure> {
  return Effect.tryPromise({
    try: (signal) => options.runProcess({
      command: file,
      args: [...args],
      env: { ...options.env },
      shell,
      // Effect's clock owns the deadline and interruption cancels the run; the native
      // timeout stays as a backstop for runners that ignore the signal.
      timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxBuffer: MAX_OUTPUT_BYTES,
      signal,
    }),
    catch: classifyFailure,
  }).pipe(
    Effect.flatMap(({ stdout, stderr }) => boundedOutcome(0, stdout, stderr)),
    Effect.catchTag("CliSpawnFailed", (error) => failureOutcome(error)),
    Effect.timeoutOrElse({
      duration: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      orElse: () => Effect.fail(new CliTimedOut()),
    }),
  );
}

function classifyFailure(cause: unknown): CliFailure {
  if (cause instanceof Error) {
    if ("code" in cause && cause.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return new CliOutputTooLarge();
    if ("code" in cause && cause.code === "ENOENT") return new CliNotFound();
    if ("killed" in cause && cause.killed) return new CliTimedOut();
  }
  return new CliSpawnFailed({ cause });
}

function failureOutcome(failure: CliSpawnFailed): Effect.Effect<CliStatusOutcome, CliFailure> {
  const error = failure.cause;
  // A numeric code is a normal non-zero exit; a string code (ENOENT, ERR_CHILD_PROCESS_STDIO_MAXBUFFER)
  // or a signal means the command never gave a usable answer.
  if (error instanceof Error && "code" in error && typeof error.code === "number"
    && !("killed" in error && error.killed) && !("signal" in error && error.signal)) {
    const { stdout, stderr } = failureOutput(error);
    return boundedOutcome(error.code, stdout, stderr);
  }
  return Effect.fail(failure);
}

function failureOutput(error: Error): { stdout: string; stderr: string } {
  const stdout = "stdout" in error && typeof error.stdout === "string" ? error.stdout : "";
  const stderr = "stderr" in error && typeof error.stderr === "string" ? error.stderr : "";
  return { stdout, stderr };
}

function boundedOutcome(code: number, stdout: string, stderr: string): Effect.Effect<CliStatusOutcome, CliOutputTooLarge> {
  if (Buffer.byteLength(stdout, "utf8") > MAX_OUTPUT_BYTES || Buffer.byteLength(stderr, "utf8") > MAX_OUTPUT_BYTES) {
    return Effect.fail(new CliOutputTooLarge());
  }
  return Effect.succeed({ kind: "exited", code, output: `${stdout}\n${stderr}`.replace(ANSI_ESCAPE_RE, "") });
}

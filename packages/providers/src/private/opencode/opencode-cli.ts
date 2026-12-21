import * as NodeChildProcess from "node:child_process";
import { runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Data, Effect } from "effect";

class OpenCodeCliFailed extends Data.TaggedError("OpenCodeCliFailed")<{ readonly cause: unknown }> {}

/** Shell metacharacters that must not appear in a CLI path passed to `shell: true`. */
const SHELL_METACHAR_RE = /[;&|`$(){}!<>"'\s\n\r]/;

/** Resolved CLI binary plus its version string from `opencode --version`. */
export interface OpenCodeCliProbe {
  binaryPath: string;
  version: string;
}

/**
 * Detect the `opencode` CLI without applying caller policy.
 * `shell: true` is required on Windows to resolve the `.cmd` shim from npm
 * global installs; paths with shell metacharacters are rejected first.
 */
export function makeOpenCodeCliProbe(runner: Pick<BoundaryRunner<never>, "run"> = { run: runBoundary }) {
  return async (cliPath: string, platform: string): Promise<OpenCodeCliProbe> => {
    const binary = cliPath.trim() || "opencode";
    if (SHELL_METACHAR_RE.test(binary) && binary !== "opencode") {
      throw new Error(`OpenCode CLI path contains invalid characters: "${binary}"`);
    }
    const operation = Effect.scoped(Effect.gen(function* () {
      const controller = yield* Effect.acquireRelease(Effect.sync(() => new AbortController()),
        (controller) => Effect.sync(() => controller.abort()));
      const process = yield* Effect.acquireRelease(Effect.try({ try: () => {
        let complete!: (result: { stdout: string }) => void;
        let fail!: (cause: unknown) => void;
        const done = new Promise<{ stdout: string }>((resolve, reject) => { complete = resolve; fail = reject; });
        const child = NodeChildProcess.execFile(binary, ["--version"], {
          timeout: 10_000,
          windowsHide: true,
          shell: platform === "win32",
          signal: controller.signal,
        }, (error, stdout) => {
          if (error) fail(error);
          else complete({ stdout });
        });
        const closed = new Promise<void>((resolve) => { child.once("close", () => resolve()); });
        return { done, closed };
      }, catch: (cause) => new OpenCodeCliFailed({ cause }) }), ({ closed }) => Effect.promise(async () => {
        controller.abort();
        // AbortError can arrive before close; do not leave the child behind the caller.
        await closed;
      }));
      const { stdout } = yield* Effect.tryPromise({ try: () => process.done, catch: (cause) => new OpenCodeCliFailed({ cause }) });
      return { binaryPath: binary, version: stdout.trim().slice(0, 128) };
    }));
    const result = await runner.run(operation.pipe(Effect.match({
      onSuccess: (value) => ({ ok: true, value } as const),
      onFailure: ({ cause }) => ({ ok: false, error: new Error(`OpenCode CLI not found at ${binary}: ${cause instanceof Error ? cause.message : String(cause)}`) } as const),
    })));
    if (!result.ok) throw result.error;
    return result.value;
  };
}

/** Detects the CLI as one finite operation without requiring a provider host. */
export const probeOpenCodeCli = makeOpenCodeCliProbe();

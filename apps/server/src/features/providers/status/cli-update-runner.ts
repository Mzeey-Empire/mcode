import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import which from "which";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { createCliStatusRunner, isSemver, type CliStatusOutcome } from "@mcode/providers";
import { Data, Effect } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { sharedProcessStartWorkerClient } from "../../../runtime/process/process-start-worker-client.js";
import { ProviderResources } from "../composition/provider-resources.js";

/** A started child acknowledges termination before its result settles. */
export interface CliUpdateProcess {
  result: Promise<CliStatusOutcome>;
  stop(): void;
}

/** The only process boundary used by the updater. Tests supply an in-memory host. */
export interface CliUpdateProcessHost {
  platform: NodeJS.Platform;
  run(args: readonly string[], timeoutMs: number): Promise<CliStatusOutcome>;
  start?(args: readonly string[], timeoutMs: number): CliUpdateProcess;
}

/** An update has either completed or has a bounded diagnostic suitable for Retry. */
export type CliUpdateResult = { ok: true } | { ok: false; reason: string };

/** Adapter discovery plus a registry-validated, exact version. */
export interface CliUpdateRequest {
  resolvedPath: string;
  npmPackage: string;
  target: string;
}

const PACKAGE_NAME = /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/;
class CliUpdateStartFailed extends Data.TaggedError("CliUpdateStartFailed") {}
class CliUpdateTimedOut extends Data.TaggedError("CliUpdateTimedOut") {}

/** Installs only CLIs owned by the npm prefix in the server's own environment. */
export class CliUpdateRunner {
  constructor(
    private readonly host?: CliUpdateProcessHost,
    private readonly resources: typeof ProviderResources.Service = ProviderResources.make(),
    private readonly runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /** Checks npm ownership without installing anything. Prefix siblings and relative paths are rejected. */
  canUpdate(resolvedPath: string): Promise<boolean> {
    return this.resources.run(this.runner, this.prefixOwned(resolvedPath));
  }

  private prefixOwned(resolvedPath: string): Effect.Effect<boolean> {
    return this.process(["prefix", "-g"], 5_000).pipe(Effect.map((result) => this.isOwned(resolvedPath, result, this.host?.platform ?? hostRuntime.platform)));
  }

  private isOwned(resolvedPath: string, result: CliStatusOutcome, platform: NodeJS.Platform): boolean {
    if (result.kind !== "exited" || result.code !== 0) return false;
    const path = platform === "win32" ? NodePath.win32 : NodePath.posix;
    let prefix = result.output.trim();
    let cli = resolvedPath;
    if (!path.isAbsolute(prefix) || !path.isAbsolute(cli)) return false;
    if (platform === "win32") {
      prefix = prefix.toLowerCase();
      cli = cli.toLowerCase();
    }
    const relative = path.relative(path.normalize(prefix), path.normalize(cli));
    return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  }

  /** Rechecks ownership immediately before installation; no caller can pass arbitrary npm arguments. */
  update(request: CliUpdateRequest): Promise<CliUpdateResult> {
    return this.resources.run(this.runner, Effect.gen({ self: this }, function* (): Effect.fn.Return<CliUpdateResult> {
      if (!isSemver(request.target) || !PACKAGE_NAME.test(request.npmPackage)) {
        return { ok: false, reason: "Invalid package or target version." };
      }
      if (!(yield* this.prefixOwned(request.resolvedPath))) {
        return { ok: false, reason: "CLI is outside the server's npm prefix or npm is unavailable." };
      }
      const result = yield* this.process(["install", "-g", `${request.npmPackage}@${request.target}`], 5 * 60 * 1000);
      if (result.kind === "failed") return { ok: false, reason: "npm update could not start or timed out." };
      if (result.code === 0) return { ok: true };
      return { ok: false, reason: (result.output.trim() || `npm exited with code ${result.code}.`).slice(0, 240) };
    }));
  }

  private process(args: readonly string[], timeoutMs: number): Effect.Effect<CliStatusOutcome> {
    return Effect.scoped(Effect.gen({ self: this }, function* () {
      let settled = false;
      const child = yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            // Promise-only hosts remain the existing isolated test seam.
            let child: CliUpdateProcess;
            if (this.host) {
              child = this.host.start?.(args, timeoutMs) ?? { result: this.host.run(args, timeoutMs), stop: () => {} };
            } else {
              const controller = new AbortController();
              child = { result: runNpm(args, timeoutMs, controller.signal).catch(() => ({ kind: "failed" })), stop: () => controller.abort() };
            }
            const result = child.result.then(
              (value) => { settled = true; return value; },
              () => { settled = true; return { kind: "failed" } satisfies CliStatusOutcome; },
            );
            return { result, stop: () => child.stop() };
          },
          catch: () => new CliUpdateStartFailed(),
        }),
        (child) => {
          if (settled) return Effect.void;
          return Effect.sync(() => child.stop()).pipe(Effect.andThen(Effect.raceFirst(
            Effect.promise(() => child.result),
            // The worker's native tree-stop backstop is five seconds. Never report an unacknowledged stop as disposal success.
            this.resources.sleep(6_000).pipe(Effect.andThen(Effect.die(new Error("npm child did not acknowledge termination")))),
          )));
        },
      );
      const result = yield* Effect.raceFirst(
        Effect.promise(() => child.result),
        this.resources.sleep(timeoutMs).pipe(Effect.andThen(Effect.fail(new CliUpdateTimedOut()))),
      );
      if (result.kind === "failed") return yield* Effect.fail(new CliUpdateStartFailed());
      return result;
    })).pipe(Effect.catch(() => Effect.succeed<CliStatusOutcome>({ kind: "failed" })));
  }
}

async function runNpm(args: readonly string[], timeoutMs: number, signal: AbortSignal): Promise<CliStatusOutcome> {
  const env = { ...process.env };
  if (args[0] === "prefix") {
    let exited = Promise.resolve();
    const result = await createCliStatusRunner({
      runProcess: (request) => {
        const pending = runPrefix(request, signal);
        exited = pending.then(() => {}, () => {});
        return pending;
      },
      platform: hostRuntime.platform, env, timeoutMs,
    })("npm", ["prefix", "-g"]);
    await exited;
    return result;
  }
  const npm = await which("npm", { nothrow: true });
  if (!npm) return { kind: "failed" };
  // npm.cmd cannot be execFile'd. Run its standard JS entry with node so package/version never enter a shell.
  if (hostRuntime.platform === "win32") {
    const node = await which("node", { nothrow: true });
    if (!node) return { kind: "failed" };
    return execNpm(node, [NodePath.join(NodePath.dirname(npm), "node_modules/npm/bin/npm-cli.js"), ...args], env, timeoutMs, signal);
  }
  return execNpm(npm, args, env, timeoutMs, signal);
}

async function runPrefix(request: Parameters<ReturnType<typeof sharedProcessStartWorkerClient>["run"]>[0], signal: AbortSignal): Promise<{ stdout: string; stderr: string }> {
  if (signal.aborted || request.signal?.aborted) throw new Error("npm prefix cancelled");
  let stdout = "";
  let stderr = "";
  let code: number | null = null;
  let failed = false;
  const append = (stream: "stdout" | "stderr", chunk: string) => {
    const output = (stream === "stdout" ? stdout : stderr) + chunk;
    if (Buffer.byteLength(output, "utf8") > 64 * 1024) { failed = true; session.stop(); return; }
    if (stream === "stdout") stdout = output;
    else stderr = output;
  };
  // Session exit acknowledges the worker's stop; buffered cancellation only acknowledges the request.
  const session = sharedProcessStartWorkerClient().open(request, {
    onStdout: (chunk) => append("stdout", chunk),
    onStderr: (chunk) => append("stderr", chunk),
    onStartError: () => { failed = true; },
    onExit: (exitCode, exitSignal) => { code = exitCode; failed ||= exitSignal !== null; },
  });
  const stop = () => session.stop();
  signal.addEventListener("abort", stop, { once: true });
  request.signal?.addEventListener("abort", stop, { once: true });
  try {
    await session.exited;
    if (failed || signal.aborted || code === null) throw new Error("npm prefix failed");
    if (code !== 0) throw Object.assign(new Error("npm prefix exited"), { code, stdout, stderr });
    return { stdout, stderr };
  } finally {
    signal.removeEventListener("abort", stop);
    request.signal?.removeEventListener("abort", stop);
  }
}

function execNpm(binary: string, args: readonly string[], env: NodeJS.ProcessEnv, timeoutMs: number, signal: AbortSignal): Promise<CliStatusOutcome> {
  return runBoundary(Effect.callback<CliStatusOutcome>((resume) => {
    if (signal.aborted) { resume(Effect.succeed({ kind: "failed" })); return; }
    let outcome: CliStatusOutcome = { kind: "failed" };
    const child = NodeChildProcess.execFile(binary, [...args], {
      env, timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true, encoding: "utf8",
    }, (error, stdout, stderr) => {
      if (!error) outcome = { kind: "exited", code: 0, output: stdout };
      else if (typeof error.code === "number") outcome = { kind: "exited", code: error.code, output: stderr || stdout };
    });
    const stop = () => { child.kill("SIGKILL"); };
    signal.addEventListener("abort", stop, { once: true });
    child.once("close", () => {
      signal.removeEventListener("abort", stop);
      resume(Effect.succeed(outcome));
    });
    return Effect.sync(() => {
      signal.removeEventListener("abort", stop);
      if (child.exitCode === null && child.signalCode === null) stop();
    });
  }));
}

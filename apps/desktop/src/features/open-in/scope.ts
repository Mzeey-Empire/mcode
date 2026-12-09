import * as NodePath from "node:path";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeChildProcess from "node:child_process";
import { ipcMain, shell } from "electron";
import { Context, Data, Effect, Fiber, Layer, Scope } from "effect";
import type { BoundaryRunner } from "@mcode/shared/effect";
import { resolvePathCommandAsync, spawnDetached } from "./launch/spawn-launch.js";
import type { OpenInIpc } from "./ipc/handlers.js";
import { createOpenInRegistry, EDITOR_CONFIGS, GIT_GUI_CONFIGS, TERMINAL_CONFIGS } from "./index.js";

/** Expected native open-in failure, mapped back to the existing IPC rejection. */
export class OpenInFailed extends Data.TaggedError("OpenInFailed")<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

/** Native I/O boundaries supplied by desktop composition or scope tests. */
export interface OpenInDependencies {
  /** Electron handler registry. */
  readonly ipc?: OpenInIpc & { removeHandler(channel: string): void };
  /** Platform selected by desktop composition. */
  readonly platform: NodeJS.Platform;
  /** Interruptible PATH lookup process. */
  readonly probeCommand?: typeof resolvePathCommandAsync;
  /** Filesystem existence probe. */
  readonly fileExists?: (path: string) => Promise<boolean>;
  /** Native detached process boundary. */
  readonly spawn?: typeof NodeChildProcess.spawn;
  /** Native file explorer boundary. */
  readonly openPath?: typeof shell.openPath;
}

/** Owns open-in registrations, detection and detached launch handshakes. */
export class OpenIn extends Context.Service<OpenIn, {
  /** Register ready-only handlers using the existing desktop runner. */
  readonly register: (runner: BoundaryRunner<OpenIn>) => Effect.Effect<void>;
}>()("@mcode/desktop/OpenIn") {}

/** Build open-in ownership in the desktop runtime's existing scope. */
export function makeOpenInLayer(dependencies: OpenInDependencies) {
  return Layer.effect(OpenIn)(Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const platform = dependencies.platform;
    const fileExists = dependencies.fileExists ?? ((path: string) => NodeFSPromises.access(path).then(() => true, () => false));
    const probeCommand = dependencies.probeCommand ?? resolvePathCommandAsync;
    const spawn = dependencies.spawn ?? NodeChildProcess.spawn;
    return {
      register: (runner: BoundaryRunner<OpenIn>) => Effect.gen(function* () {
        const ipc = dependencies.ipc ?? ipcMain;
        function io<A>(operation: string, work: (signal: AbortSignal) => Promise<A>) {
          return Effect.tryPromise({ try: work, catch: (cause) => new OpenInFailed({ operation, cause }) });
        }
        async function invoke<A>(work: Effect.Effect<A, OpenInFailed>): Promise<A> {
          const result = await runner.run(work.pipe(
            Effect.match({
              onFailure: (failure): { ok: false; failure: OpenInFailed } => ({ ok: false, failure }),
              onSuccess: (value): { ok: true; value: A } => ({ ok: true, value }),
            }),
            Effect.forkIn(scope),
            Effect.flatMap(Fiber.join),
          ));
          if (!result.ok) throw result.failure.cause;
          return result.value;
        }
        const registry = yield* Effect.cached(io("detect", async (signal) => {
          const commands = new Map<string, string | null>();
          const paths = new Map<string, boolean>();
          const configs = [
            ...EDITOR_CONFIGS.map((config) => ({ command: config.id, windowsPaths: config.windowsPaths })),
            ...GIT_GUI_CONFIGS,
            ...(platform === "win32" ? TERMINAL_CONFIGS : []),
          ];
          for (const config of configs) {
            if (signal.aborted) break;
            commands.set(config.command, await probeCommand(config.command, platform, signal));
            if (platform === "win32") {
              for (const path of config.windowsPaths ?? []) {
                if (signal.aborted) break;
                paths.set(path, await fileExists(path));
              }
            }
          }
          return createOpenInRegistry(platform, {
            resolveExecutable: (command, _platform, windowsPaths) => {
              const resolved = commands.get(command) ?? windowsPaths?.find((path) => paths.get(path)) ?? null;
              return () => resolved;
            },
            terminal: { commandOnPath: (command) => commands.get(command) != null, fileExists: (path) => paths.get(path) ?? false, spawn },
            launch: (command, args, launchPlatform) => invoke(io("spawn", (signal) => spawnDetached(command, args, launchPlatform, spawn, signal))),
            openPath: (path) => invoke(io("shell", () => (dependencies.openPath ?? shell.openPath)(path))),
          });
        }));
        for (const [channel, handler] of [
          ["list-open-in-apps", () => invoke(Effect.map(registry, (apps) => apps.list()))],
          ["open-in", (_event: unknown, appId: string, targetPath: unknown, line?: number) => invoke(Effect.gen(function* () {
            if (typeof targetPath !== "string" || !NodePath.isAbsolute(targetPath)) {
              return yield* Effect.fail(new OpenInFailed({ operation: "validate", cause: new Error("Open-in path must be absolute") }));
            }
            const exists = yield* io("validate", () => fileExists(targetPath));
            if (!exists) return yield* Effect.fail(new OpenInFailed({ operation: "validate", cause: new Error(`Path does not exist: ${targetPath}`) }));
            const apps = yield* registry;
            yield* io("launch", () => apps.launch(appId, { path: targetPath, line }));
          }))],
        ] satisfies [string, Parameters<OpenInIpc["handle"]>[1]][]) {
          yield* Effect.acquireRelease(
            Effect.sync(() => ipc.handle(channel, handler)),
            () => Effect.sync(() => ipc.removeHandler(channel)),
          );
        }
      }).pipe(Effect.provideService(Scope.Scope, scope)),
    };
  }));
}


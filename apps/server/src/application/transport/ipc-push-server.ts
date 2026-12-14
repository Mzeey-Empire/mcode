import * as NodeNet from "node:net";
import type { MessagePortLike } from "./port-push.js";
import { logger } from "@mcode/shared";
import { runBoundary } from "@mcode/shared/effect";
import { Data, Effect, Exit, Scope } from "effect";

class IpcListenFailed extends Data.TaggedError("IpcListenFailed")<{
  readonly cause: unknown;
}> {}

/**
 * IPC push server using named pipes (Windows) or Unix domain sockets (macOS/Linux).
 * Each connected client gets a MessagePortLike adapter for use with PortPush.
 */
export class IpcPushServer {
  private server: NodeNet.Server | null = null;
  private connectionHandler: ((port: MessagePortLike) => void) | null = null;
  private scope: Scope.Closeable | null = null;
  private readonly sockets = new Set<NodeNet.Socket>();

  /** Whether the server is actively listening. */
  get isListening(): boolean {
    return this.server?.listening ?? false;
  }

  /** Register a handler called when a client connects. */
  onConnection(handler: (port: MessagePortLike) => void): void {
    this.connectionHandler = handler;
  }

  /** Start listening on the given IPC path. */
  async listen(ipcPath: string): Promise<void> {
    const scope = await runBoundary(Scope.make());
    this.scope = scope;
    const reply = await runBoundary(Effect.gen({ self: this }, function* () {
      const server = yield* Effect.acquireRelease(
        Effect.sync(() => NodeNet.createServer((socket) => {
          void this.acceptSocket(socket, scope);
        })),
        (resource) => Effect.callback<void>((resume) => {
          resource.close(() => {
            this.server = null;
            resume(Effect.void);
          });
        }),
      );
      this.server = server;
      yield* Effect.callback<void, IpcListenFailed>((resume) => {
        const onError = (cause: Error) => resume(Effect.fail(new IpcListenFailed({ cause })));
        server.once("error", onError);
        server.listen(ipcPath, () => {
          server.removeListener("error", onError);
          server.on("error", (err) => {
            logger.error("IPC server error", { error: err.message });
          });
          logger.info("IPC push server started", { path: ipcPath });
          resume(Effect.void);
        });
        return Effect.sync(() => { server.removeListener("error", onError); });
      });
      return { ok: true } as const;
    }).pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.onExit((exit) => {
        if (Exit.isSuccess(exit)) return Effect.void;
        this.scope = null;
        return Scope.close(scope, exit);
      }),
      Effect.catchTag("IpcListenFailed", (error) => Effect.succeed({ ok: false, cause: error.cause } as const)),
    ));
    if (!reply.ok) {
      this.scope = null;
      throw reply.cause;
    }
  }

  private acceptSocket(socket: NodeNet.Socket, serverScope: Scope.Scope): Promise<void> {
    return runBoundary(Effect.gen({ self: this }, function* () {
      const scope = yield* Scope.fork(serverScope);
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          this.sockets.add(socket);
          return socket;
        }),
        (resource) => Effect.sync(() => {
          this.sockets.delete(resource);
          resource.destroy();
        }),
      ).pipe(Effect.provideService(Scope.Scope, scope));
      socket.on("close", () => { void runBoundary(Scope.close(scope, Exit.void)); });
      socket.on("error", (err) => {
        logger.error("IPC socket error", { error: err.message });
      });
      if (!socket.destroyed) this.connectionHandler?.(createSocketAdapter(socket));
    }));
  }

  /** Stops serving immediately so fatal and watchdog exits can persist diagnostics safely. */
  stopForExit(): void {
    this.disconnectClients();
    if (this.server?.listening) this.server.close();
  }

  /** Close the server and all connected sockets. */
  async close(): Promise<void> {
    const scope = this.scope;
    this.scope = null;
    if (scope) await runBoundary(Scope.close(scope, Exit.void));
  }

  private disconnectClients(): void {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
  }
}

/**
 * Wrap a net.Socket in a MessagePortLike adapter.
 * Uses length-prefixed binary framing: [4-byte BE uint32 length][JSON payload].
 */
function createSocketAdapter(socket: NodeNet.Socket): MessagePortLike {
  return {
    postMessage(message: unknown): void {
      const json = JSON.stringify(message);
      const payload = Buffer.from(json, "utf-8");
      const frame = Buffer.allocUnsafe(4 + payload.length);
      frame.writeUInt32BE(payload.length, 0);
      payload.copy(frame, 4);
      try {
        socket.write(frame);
      } catch {
        logger.warn("IPC write failed, destroying socket");
        socket.destroy();
      }
    },

    close(): void {
      socket.end();
      socket.destroy();
    },

    on(event: string, listener: (...args: unknown[]) => void): void {
      if (event === "close" || event === "error") {
        socket.on(event, listener);
      }
    },
  };
}

/**
 * Generate a platform-appropriate IPC path for the server process.
 * Windows uses a named pipe; macOS/Linux use a Unix domain socket in mcodeDir.
 */
export function generateIpcPath(pid: number, mcodeDir: string, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return `\\\\.\\pipe\\mcode-${pid}`;
  }
  if (platform === "darwin" || platform === "linux") {
    return `${mcodeDir}/mcode-${pid}.sock`;
  }
  throw new Error(`Unsupported IPC platform: ${platform}`);
}

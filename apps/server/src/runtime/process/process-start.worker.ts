import { describeProcessStartFailure, runProcessStart, openProcessStart, type ProcessStartSession, type ProcessOutputObserver } from "./process-start.js";
import { PROCESS_START_WORKER_SHUTDOWN_ID, type ProcessStartObservedStreams, type ProcessStartWorkerInbound, type ProcessStartWorkerOutbound } from "./process-start-worker-client.js";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import { Context, Data, Effect, Layer, ManagedRuntime } from "effect";

class ProcessStartFailed extends Data.TaggedError("ProcessStartFailed")<{
  readonly failure: ReturnType<typeof describeProcessStartFailure>;
}> {}

class ProcessWorker extends Context.Service<ProcessWorker, {
  readonly sessions: Map<number, ProcessStartSession>;
  readonly runs: Map<number, { readonly controller: AbortController; readonly settled: Promise<void> }>;
}>()("@mcode/server/ProcessWorker") {}

async function drainProcesses(state: ReturnType<typeof ProcessWorker.of>): Promise<void> {
  const exits = [...state.sessions.values()].map((session) => {
    session.stop();
    return session.exited;
  });
  for (const run of state.runs.values()) {
    run.controller.abort();
    exits.push(run.settled);
  }
  await Promise.all(exits);
}

const runtime = ManagedRuntime.make(Layer.effect(ProcessWorker)(Effect.acquireRelease(
  Effect.sync(() => ProcessWorker.of({ sessions: new Map(), runs: new Map() })),
  (state) => Effect.promise(() => drainProcesses(state)),
)));
const boundary = makeBoundaryRunner(runtime);
function post(message: ProcessStartWorkerOutbound): void {
  globalThis.postMessage(message);
}

function forwardOutput(id: number, observe: ProcessStartObservedStreams): ProcessOutputObserver {
  return {
    ...(observe.stdout ? { onStdout: (chunk: string) => post({ id, output: "stdout", chunk }) } : {}),
    ...(observe.stderr ? { onStderr: (chunk: string) => post({ id, output: "stderr", chunk }) } : {}),
    ...(observe.stdinError ? { onStdinError: (message: string) => post({ id, stdinError: message }) } : {}),
  };
}

async function startWorker(): Promise<void> {
  const processes = await boundary.run(ProcessWorker);
  const { sessions, runs } = processes;
  let closing = false;

  globalThis.onmessage = (event: MessageEvent<ProcessStartWorkerInbound>): void => {
    const message = event.data;
    const { id } = message;
    if (closing) return;
    if (message.kind === "stop" && id === PROCESS_START_WORKER_SHUTDOWN_ID) {
      closing = true;
      // ManagedRuntime disposal interrupts its fibers before releasing the layer.
      // Drain real children first, while their completion fibers can still reply.
      void boundary.run(Effect.promise(() => drainProcesses(processes))).then(() => runtime.dispose()).then(() => {
        post({ id, exited: true });
        globalThis.close();
      });
      return;
    }
    handleMessage(message);
  };

  function handleMessage(message: ProcessStartWorkerInbound): void {
    const { id } = message;
    if (message.kind === "cancel") {
      runs.get(id)?.controller.abort();
      return;
    }
    if (message.kind === "write") {
      sessions.get(id)?.write(message.text);
      return;
    }
    if (message.kind === "stop") {
      sessions.get(id)?.stop(message.graceful);
      return;
    }
    const { request, observe } = message;
    if (message.kind === "open") {
      const session = openProcessStart(request, {
        ...(observe ? forwardOutput(id, observe) : {}),
        onSpawn: (pid) => post({ id, pid }),
        onStartError: (startError) => post({ id, startError }),
        onExit: (code, signal) => post({ id, exit: { code, signal } }),
      });
      sessions.set(id, session);
      void session.exited.then(() => {
        sessions.delete(id);
        post({ id, exited: true });
      });
      return;
    }
    let resolveSettled!: () => void;
    let rejectSettled!: (cause: unknown) => void;
    const settled = new Promise<void>((resolve, reject) => { resolveSettled = resolve; rejectSettled = reject; });
    const program = Effect.scoped(Effect.gen(function* () {
      const controller = yield* Effect.acquireRelease(
        Effect.sync(() => new AbortController()),
        (owned) => Effect.sync(() => owned.abort()),
      );
      runs.set(id, { controller, settled });
      return yield* Effect.tryPromise({
        try: () => runProcessStart({ ...request, signal: controller.signal }, observe ? forwardOutput(id, observe) : undefined),
        catch: (error) => new ProcessStartFailed({ failure: describeProcessStartFailure(error) }),
      });
    })).pipe(
      Effect.map((result): ProcessStartWorkerOutbound => ({ id, ok: true, result })),
      Effect.catchTag("ProcessStartFailed", ({ failure }) => Effect.succeed<ProcessStartWorkerOutbound>({ id, ok: false, failure })),
    );
    void boundary.run(program).then((reply) => {
      runs.delete(id);
      post(reply);
      resolveSettled();
    }, rejectSettled);
  }
}

void startWorker();

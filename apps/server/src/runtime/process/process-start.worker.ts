import { describeProcessStartFailure, runProcessStart, openProcessStart, type ProcessStartSession, type ProcessOutputObserver } from "./process-start.js";
import type { ProcessStartObservedStreams, ProcessStartWorkerInbound, ProcessStartWorkerOutbound } from "./process-start-worker-client.js";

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

const sessions = new Map<number, ProcessStartSession>();
const runs = new Map<number, AbortController>();

globalThis.onmessage = (event: MessageEvent<ProcessStartWorkerInbound>): void => {
  const message = event.data;
  const { id } = message;
  if (message.kind === "cancel") {
    runs.get(id)?.abort();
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
  const controller = new AbortController();
  runs.set(id, controller);
  runProcessStart({ ...request, signal: controller.signal }, observe ? forwardOutput(id, observe) : undefined).then(
    (result) => {
      runs.delete(id);
      post({ id, ok: true, result });
    },
    (error: unknown) => {
      runs.delete(id);
      post({ id, ok: false, failure: describeProcessStartFailure(error) });
    },
  );
};

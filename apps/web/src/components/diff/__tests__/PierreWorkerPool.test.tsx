import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PierreWorkerPool, WhileWorkerPoolStarting } from "../PierreWorkerPool";

const library = vi.hoisted(() => ({
  pool: undefined as undefined | {
    subscribeToStatChanges: (notify: () => void) => () => void;
    isInitialized: () => boolean;
    getStats: () => { workersFailed: boolean };
  },
}));

vi.mock("@pierre/diffs/react", async (importOriginal) => ({
  ...await importOriginal<typeof import("@pierre/diffs/react")>(),
  useWorkerPool: () => library.pool,
}));

afterEach(() => { vi.unstubAllGlobals(); });

it("retains three shared workers until the last diff surface closes and recreates them on reopen", async () => {
  const workers: Array<{ readonly terminate: ReturnType<typeof vi.fn> }> = [];
  vi.stubGlobal("Worker", class extends EventTarget {
    readonly terminate = vi.fn();
    constructor() {
      super();
      workers.push(this);
    }
    postMessage(): void {}
  });
  const first = render(<PierreWorkerPool>First diff</PierreWorkerPool>);
  const second = render(<PierreWorkerPool>Second diff</PierreWorkerPool>);
  await waitFor(() => expect(workers).toHaveLength(3));
  first.unmount();
  expect(workers.map((worker) => worker.terminate.mock.calls.length)).toEqual([0, 0, 0]);
  second.unmount();
  expect(workers.map((worker) => worker.terminate.mock.calls.length)).toEqual([1, 1, 1]);
  const reopened = render(<PierreWorkerPool>Reopened diff</PierreWorkerPool>);
  await waitFor(() => expect(workers).toHaveLength(6));
  reopened.unmount();
  expect(workers.map((worker) => worker.terminate.mock.calls.length)).toEqual([1, 1, 1, 1, 1, 1]);
});

function startingPool(initialized: () => boolean = () => false) {
  const unsubscribe = vi.fn();
  const subscribeToStatChanges = vi.fn((_notify: () => void) => unsubscribe);
  library.pool = { subscribeToStatChanges, isInitialized: initialized, getStats: () => ({ workersFailed: false }) };
  return { subscribeToStatChanges, unsubscribe };
}

describe("WhileWorkerPoolStarting", () => {
  it("shows its placeholder while the pool starts and nothing once it has", () => {
    let initialized = false;
    startingPool(() => initialized);
    const view = render(<WhileWorkerPoolStarting>Starting the diff workers</WhileWorkerPoolStarting>);
    expect(screen.getByText("Starting the diff workers")).toBeVisible();

    initialized = true;
    view.rerender(<WhileWorkerPoolStarting>Starting the diff workers</WhileWorkerPoolStarting>);

    expect(screen.queryByText("Starting the diff workers")).not.toBeInTheDocument();
  });

  it("subscribes to the pool once, however many times the view renders", () => {
    const { subscribeToStatChanges, unsubscribe } = startingPool();
    const view = render(<WhileWorkerPoolStarting>Starting</WhileWorkerPoolStarting>);
    for (let pass = 0; pass < 3; pass += 1) {
      view.rerender(<WhileWorkerPoolStarting>{`Starting ${pass}`}</WhileWorkerPoolStarting>);
    }

    expect(subscribeToStatChanges).toHaveBeenCalledTimes(1);
    expect(unsubscribe).not.toHaveBeenCalled();
  });
});

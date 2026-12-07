import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { WhileWorkerPoolStarting } from "../PierreWorkerPool";

const library = vi.hoisted(() => ({
  pool: undefined as undefined | {
    subscribeToStatChanges: (notify: () => void) => () => void;
    isInitialized: () => boolean;
    getStats: () => { workersFailed: boolean };
  },
}));

vi.mock("@pierre/diffs/react", () => ({
  useWorkerPool: () => library.pool,
  WorkerPoolContextProvider: ({ children }: { children: React.ReactNode }) => children,
}));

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

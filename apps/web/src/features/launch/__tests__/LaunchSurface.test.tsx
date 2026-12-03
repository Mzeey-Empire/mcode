import type { LaunchBridge, LaunchState } from "@mcode/contracts/launch";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LaunchSurface } from "../LaunchSurface";
import { refused } from "./launch-fixtures";

type ResizeCallback = (entries: ResizeObserverEntry[]) => void;

function createFakeBridge(initial: Promise<LaunchState>) {
  const listeners = new Set<(state: LaunchState) => void>();
  const reportContentSize = vi.fn<(height: number) => void>();
  const quit = vi.fn<LaunchBridge["quit"]>(() => Promise.resolve());
  const bridge: LaunchBridge = {
    getState: () => initial,
    onState: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reportContentSize,
    animatesResize: false,
    quit,
    copyDetails: () => Promise.resolve(),
    openDataFolder: () => Promise.resolve(),
  };
  const push = (state: LaunchState) => act(() => listeners.forEach((listener) => listener(state)));
  return { bridge, push, reportContentSize, quit, listeners };
}

let resizeCallbacks: ResizeCallback[] = [];

beforeEach(() => {
  resizeCallbacks = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeCallback) {
        resizeCallbacks.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.desktopBridge;
});

function installBridge(bridge: LaunchBridge): void {
  window.desktopBridge = { launch: bridge } as unknown as typeof window.desktopBridge;
}

/** Lays the card out as a browser would: its own height, or the window's while it is held to the window. */
function layOutCard(card: Element, height: number): void {
  card.getBoundingClientRect = () => ({ height: card.hasAttribute("data-scrolling") ? Math.min(height, window.innerHeight) : height }) as DOMRect;
}

function measure(): void {
  act(() => resizeCallbacks.forEach((callback) => callback([])));
}

function growWindow(height: number): void {
  vi.stubGlobal("innerHeight", height);
  act(() => window.dispatchEvent(new Event("resize")));
}

describe("LaunchSurface", () => {
  it("draws the state the desktop pushes, and each newer count replaces the last", async () => {
    const fake = createFakeBridge(Promise.resolve({ kind: "starting" }));
    installBridge(fake.bridge);
    render(<LaunchSurface />);
    expect(await screen.findByText("Starting")).toBeInTheDocument();

    await fake.push({ kind: "updating", stage: "applying", done: 3, total: 20 });
    expect(screen.getByText("3 of 20")).toBeInTheDocument();

    await fake.push({ kind: "updating", stage: "checking", done: 20, total: 20 });
    expect(screen.getByText("Checking")).toBeInTheDocument();
    expect(screen.getByText("20 of 20")).toBeInTheDocument();
  });

  it("keeps the last content on screen when the desktop reports ready, so the card fades out without flashing another state", async () => {
    const fake = createFakeBridge(Promise.resolve({ kind: "starting" }));
    installBridge(fake.bridge);
    render(<LaunchSurface />);
    await fake.push({ kind: "updating", stage: "applying", done: 19, total: 20 });

    await fake.push({ kind: "ready" });

    expect(screen.getByText("19 of 20")).toBeInTheDocument();
    expect(screen.queryByText("Starting")).not.toBeInTheDocument();
  });

  it("does not let the first state answer overwrite a push that arrived before it", async () => {
    let answer: (state: LaunchState) => void = () => {};
    const fake = createFakeBridge(new Promise<LaunchState>((resolve) => { answer = resolve; }));
    installBridge(fake.bridge);
    render(<LaunchSurface />);

    await fake.push({ kind: "updating", stage: "applying", done: 5, total: 20 });
    await act(async () => answer({ kind: "starting" }));

    expect(screen.getByText("5 of 20")).toBeInTheDocument();
  });

  it("reports the card's height, rounded up, whenever it changes", async () => {
    const fake = createFakeBridge(Promise.resolve({ kind: "starting" }));
    installBridge(fake.bridge);
    render(<LaunchSurface />);
    await screen.findByText("Starting");

    layOutCard(screen.getByLabelText("Mcode launch window"), 114.4);
    measure();

    expect(fake.reportContentSize).toHaveBeenCalledExactlyOnceWith(115);
  });

  it("reports a failure card's whole height and holds the card to the window only until the window grows to fit it", async () => {
    const fake = createFakeBridge(Promise.resolve({ kind: "starting" }));
    installBridge(fake.bridge);
    render(<LaunchSurface />);
    await screen.findByText("Starting");
    // The window still has the progress card's height when the failure arrives.
    vi.stubGlobal("innerHeight", 114);
    await fake.push({ kind: "failed", failure: { kind: "unexpected", message: "boom" } });
    const card = screen.getByRole("alert");
    layOutCard(card, 200);

    measure();
    measure();

    expect(fake.reportContentSize).toHaveBeenLastCalledWith(200);
    expect(card).toHaveAttribute("data-scrolling");

    // The desktop grows the window; the held card is back at the size it reported, so only the window's resize says so.
    growWindow(200);

    expect(card).not.toHaveAttribute("data-scrolling");
  });

  it("keeps a card taller than the work area held to the window, and still reports its whole height", async () => {
    const fake = createFakeBridge(Promise.resolve({ kind: "starting" }));
    installBridge(fake.bridge);
    render(<LaunchSurface />);
    await screen.findByText("Starting");
    vi.stubGlobal("innerHeight", 185);
    await fake.push({ kind: "failed", failure: { kind: "unexpected", message: "boom" } });
    const card = screen.getByRole("alert");
    await userEvent.click(screen.getByRole("button", { name: "Details" }));
    layOutCard(card, 1468);

    measure();
    // The work area stops the window at 768 px.
    growWindow(768);
    measure();

    expect(fake.reportContentSize).toHaveBeenLastCalledWith(1468);
    expect(card).toHaveAttribute("data-scrolling");
  });

  it("draws the failure the desktop pushes, and Quit reaches the desktop", async () => {
    const fake = createFakeBridge(Promise.resolve({ kind: "starting" }));
    installBridge(fake.bridge);
    render(<LaunchSurface />);
    await screen.findByText("Starting");

    await fake.push({ kind: "failed", failure: refused("database-newer") });
    await userEvent.click(screen.getByRole("button", { name: "Quit" }));

    expect(screen.getByRole("heading", { name: "Mcode cannot open this data" })).toBeInTheDocument();
    expect(fake.quit).toHaveBeenCalledOnce();
  });

  it("stops listening to the desktop once it is gone", async () => {
    const fake = createFakeBridge(Promise.resolve({ kind: "starting" }));
    installBridge(fake.bridge);
    const view = render(<LaunchSurface />);
    await screen.findByText("Starting");
    expect(fake.listeners.size).toBe(1);

    view.unmount();

    expect(fake.listeners.size).toBe(0);
  });

  it("shows the starting card when no desktop bridge exists, as in a browser tab", () => {
    render(<LaunchSurface />);

    expect(screen.getByText("Starting")).toBeInTheDocument();
  });
});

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

function stubBox(element: Element, box: { readonly height?: number; readonly scrollHeight?: number; readonly clientHeight?: number }): void {
  if (box.height !== undefined) element.getBoundingClientRect = () => ({ height: box.height }) as DOMRect;
  if (box.scrollHeight !== undefined) Object.defineProperty(element, "scrollHeight", { configurable: true, value: box.scrollHeight });
  if (box.clientHeight !== undefined) Object.defineProperty(element, "clientHeight", { configurable: true, value: box.clientHeight });
}

function installBridge(bridge: LaunchBridge): void {
  window.desktopBridge = { launch: bridge } as unknown as typeof window.desktopBridge;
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

    stubBox(screen.getByLabelText("Mcode launch window"), { height: 114.4 });
    act(() => resizeCallbacks.forEach((callback) => callback([])));

    expect(fake.reportContentSize).toHaveBeenCalledExactlyOnceWith(115);
  });

  it("reports a failure card's whole height while its Details scroll inside a window too short for it", async () => {
    const fake = createFakeBridge(Promise.resolve({ kind: "starting" }));
    installBridge(fake.bridge);
    render(<LaunchSurface />);
    await screen.findByText("Starting");
    const message = Array.from({ length: 40 }, (_, line) => "line " + line).join("\n");
    await fake.push({ kind: "failed", failure: { kind: "unexpected", message } });
    await userEvent.click(screen.getByRole("button", { name: "Details" }));
    const card = screen.getByRole("alert");
    const errorBox = card.querySelector<HTMLElement>("[data-launch-scroll]")!;
    const measure = () => act(() => resizeCallbacks.forEach((callback) => callback([])));

    // The window is 768 px tall: the card fills it, and 700 px of the error is scrolled out of sight.
    stubBox(card, { height: window.innerHeight });
    stubBox(errorBox, { clientHeight: 200, scrollHeight: 900 });
    measure();

    expect(fake.reportContentSize).toHaveBeenLastCalledWith(1468);
    expect(card).toHaveAttribute("data-scrolling");

    // Once the window has grown to fit, nothing scrolls and the card is its own height.
    vi.stubGlobal("innerHeight", 1468);
    stubBox(card, { height: 1468 });
    stubBox(errorBox, { clientHeight: 900, scrollHeight: 900 });
    measure();

    expect(fake.reportContentSize).toHaveBeenLastCalledWith(1468);
    expect(card).not.toHaveAttribute("data-scrolling");
  });

  it("keeps reporting a failure card's whole height once a window too short for it holds the card to its own height", async () => {
    const fake = createFakeBridge(Promise.resolve({ kind: "starting" }));
    installBridge(fake.bridge);
    render(<LaunchSurface />);
    await screen.findByText("Starting");
    // The window still has the progress card's height when the failure arrives.
    vi.stubGlobal("innerHeight", 114);
    await fake.push({ kind: "failed", failure: { kind: "unexpected", message: "boom" } });
    const card = screen.getByRole("alert");
    const measure = () => act(() => resizeCallbacks.forEach((callback) => callback([])));

    stubBox(card, { height: 200 });
    measure();
    expect(fake.reportContentSize).toHaveBeenLastCalledWith(200);
    expect(card).toHaveAttribute("data-scrolling");

    // Held to the window, the card's button row overflows it: 86 px of the card is out of sight below a 1 px border.
    stubBox(card, { height: 114, clientHeight: 112, scrollHeight: 198 });
    measure();

    expect(fake.reportContentSize).toHaveBeenLastCalledWith(200);
    expect(card).toHaveAttribute("data-scrolling");
  });

  it("leaves out what a closed Details panel holds when it reports the card's height", async () => {
    const fake = createFakeBridge(Promise.resolve({ kind: "starting" }));
    installBridge(fake.bridge);
    render(<LaunchSurface />);
    await screen.findByText("Starting");
    await fake.push({ kind: "failed", failure: { kind: "unexpected", message: "boom" } });
    const card = screen.getByRole("alert");
    stubBox(card, { height: 200 });
    stubBox(card.querySelector<HTMLElement>("[data-launch-scroll]")!, { clientHeight: 0, scrollHeight: 400 });

    act(() => resizeCallbacks.forEach((callback) => callback([])));

    expect(fake.reportContentSize).toHaveBeenLastCalledWith(200);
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

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import type { ReplayCommand, ReplayStatus } from "@mcode/contracts/models/replay";
import { ReplayTransportBar, compactTransportFor, scrubberInlineFor } from "../ReplayTransportBar";

const initial: ReplayStatus = {
  fixtureId: "fixture", title: "Recording", rootThreadId: "root",
  threadIds: ["root", "child"], generation: 1, cursor: 0, eventCount: 10, offsetMs: 0,
  durationMs: 60_000, playing: false, speed: 1, loop: null,
  error: null,
};

afterEach(cleanup);

function mount(status: ReplayStatus = initial) {
  const commands: ReplayCommand[] = [];
  const view = render(<ReplayTransportBar status={status} command={(command) => commands.push(command)} />);
  return { commands, ...view };
}

async function painted() {
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

describe("replay transport layout", () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps the scrubber on the controls' row until it would be squeezed", () => {
    expect(scrubberInlineFor(1000)).toBe(true);
    // A 760px window leaves the main column about 480px wide.
    expect(scrubberInlineFor(480)).toBe(true);
    expect(scrubberInlineFor(300)).toBe(false);
    // An unmeasured bar keeps it inline rather than flashing a second row.
    expect(scrubberInlineFor(0)).toBe(true);
  });

  it("puts the scrubber on its own row only in a bar too narrow for it", () => {
    const at = (width: number) => {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, width, 40));
      mount();
      const placement = screen.getByRole("slider", { name: "Seek replay" }).closest("[data-scrubber]")?.getAttribute("data-scrubber");
      cleanup();
      return placement;
    };
    expect(at(480)).toBe("inline");
    expect(at(320)).toBe("below");
  });

  it("moves Restart and the speed into the menu where that keeps the scrubber on the row", () => {
    // 200% zoom on a 1200x800 window leaves the main column about 372px wide.
    expect(compactTransportFor(372)).toBe(true);
    expect(compactTransportFor(480)).toBe(false);
    expect(compactTransportFor(1200)).toBe(false);
    // Too narrow even without them: keep every control and wrap rather than hide them for nothing.
    expect(compactTransportFor(300)).toBe(false);
    expect(compactTransportFor(0)).toBe(false);
  });

  it("keeps Restart and the speed on the bar at a comfortable width and offers them in the menu at zoom width", async () => {
    const at = (width: number) => {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, width, 40));
      return mount();
    };
    at(480);
    expect(screen.getByRole("button", { name: "Restart" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Playback speed" })).toBeInTheDocument();
    cleanup();

    const { commands } = at(372);
    expect(screen.getByRole("slider", { name: "Seek replay" }).closest("[data-scrubber]")?.getAttribute("data-scrubber")).toBe("inline");
    expect(screen.queryByRole("button", { name: "Restart" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Playback speed" })).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "More replay controls" }));
    expect(await screen.findByRole("menuitemradio", { name: /^1x/ })).toHaveAttribute("aria-checked", "true");
    await user.click(screen.getByRole("menuitemradio", { name: "2x" }));
    await painted();
    expect(commands).toEqual([{ type: "setSpeed", speed: 2 }]);
    await user.click(screen.getByRole("button", { name: "More replay controls" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Restart/ }));
    await painted();
    expect(commands).toEqual([{ type: "setSpeed", speed: 2 }, { type: "restart" }]);
  });
});

describe("replay transport", () => {
  it("previews a drag locally and commits one seek on release", async () => {
    const user = userEvent.setup();
    const { commands } = mount();
    const slider = screen.getByRole("slider", { name: "Seek replay" });
    const control = slider.closest('[data-slot="slider-control"]');
    if (!control) throw new Error("Missing slider control");
    // jsdom does not implement pointer capture.
    let captured = false;
    Object.defineProperties(control, {
      setPointerCapture: { value: () => { captured = true; } },
      hasPointerCapture: { value: () => captured },
      releasePointerCapture: { value: () => { captured = false; } },
    });
    vi.spyOn(control, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 20));
    await user.pointer([{ target: slider, keys: "[MouseLeft>]", coords: { x: 0, y: 10 } },
      { target: control, coords: { x: 50, y: 10 } }]);
    expect(screen.getByText("0:30 / 1:00")).toBeVisible();
    await painted();
    expect(commands).toEqual([]);
    await user.pointer({ target: control, keys: "[/MouseLeft]", coords: { x: 50, y: 10 } });
    await painted();
    expect(commands).toEqual([{ type: "seek", offsetMs: 30_000 }]);
  });

  it("returns to the server's position when a committed seek fails", async () => {
    const commands: ReplayCommand[] = [];
    const { rerender } = render(<ReplayTransportBar status={initial} command={(command) => commands.push(command)} />);
    const slider = screen.getByRole("slider", { name: "Seek replay" });
    fireEvent.keyDown(slider, { key: "End" });
    fireEvent.keyUp(slider, { key: "End" });
    await painted();
    expect(commands).toEqual([{ type: "seek", offsetMs: 60_000 }]);
    // A failed rebuild keeps the generation, so only the new status can release the preview.
    rerender(<ReplayTransportBar status={{ ...initial, offsetMs: 12_000, cursor: 3, error: "Seek failed" }} command={(command) => commands.push(command)} />);
    rerender(<ReplayTransportBar status={{ ...initial, offsetMs: 12_000, cursor: 3 }} command={(command) => commands.push(command)} />);
    expect(screen.getByText("0:12 / 1:00")).toBeVisible();
  });

  it("commits a keyboard seek without also running the toolbar shortcut", async () => {
    const { commands } = mount({ ...initial, offsetMs: 12_000, cursor: 3 });
    const slider = screen.getByRole("slider", { name: "Seek replay" });
    fireEvent.keyDown(slider, { key: "End" });
    fireEvent.keyUp(slider, { key: "End" });
    await painted();
    expect(commands).toEqual([{ type: "seek", offsetMs: 60_000 }]);
  });

  it("can step through events tied at the recording's final timestamp", () => {
    mount({ ...initial, cursor: 9, offsetMs: 60_000 });
    expect(screen.getByRole("button", { name: "Step forward" })).toBeEnabled();
  });
  it("disables backward step at the start, forward step at the end, and an incomplete loop", async () => {
    const { rerender, commands } = mount();
    expect(screen.getByRole("button", { name: "Step back" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Step forward" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Toggle loop" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Set loop start" }));
    await painted();
    expect(screen.getByRole("button", { name: "Toggle loop" })).toBeDisabled();
    rerender(<ReplayTransportBar status={{ ...initial, cursor: 10, offsetMs: 60_000 }} command={(command) => commands.push(command)} />);
    expect(screen.getByRole("button", { name: "Step back" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Step forward" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Set loop end" }));
    await painted();
    expect(screen.getByRole("button", { name: "Toggle loop" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Toggle loop" }));
    await painted();
    expect(commands).toEqual([{ type: "setLoop", a: { cursor: 0, offsetMs: 0 }, b: { cursor: 10, offsetMs: 60_000 } }]);
  });

  it("scopes shortcuts to the bar and sends playback, step, seek and restart commands", async () => {
    const { commands } = mount({ ...initial, cursor: 4, offsetMs: 12_000 });
    const bar = screen.getByRole("toolbar", { name: "Replay controls" });
    fireEvent.keyDown(bar, { key: " " });
    fireEvent.keyDown(bar, { key: "ArrowLeft" });
    fireEvent.keyDown(bar, { key: "ArrowRight" });
    fireEvent.keyDown(bar, { key: "ArrowLeft", shiftKey: true });
    fireEvent.keyDown(bar, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(bar, { key: "Home" });
    await painted();
    expect(commands).toEqual([
      { type: "play" }, { type: "step", direction: -1 }, { type: "step", direction: 1 },
      { type: "seek", offsetMs: 7_000 }, { type: "seek", offsetMs: 17_000 }, { type: "restart" },
    ]);
  });

  it("keeps the time and the controls when the server reports an error", () => {
    mount({ ...initial, offsetMs: 12_000, error: "Replay failed" });
    // The transcript announces a failure; the transport keeps showing where the recording stands.
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("0:12 / 1:00")).toBeVisible();
    expect(screen.getByRole("button", { name: "Play" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled();
  });
});

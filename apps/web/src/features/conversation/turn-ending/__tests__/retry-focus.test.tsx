// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RestartingTurnEndNotice } from "../TurnEndNotice";
import { noteRetryFocus } from "../retry-focus";
import type { TurnEndNoticeView } from "../turn-ending-notice";

const RETRIED: TurnEndNoticeView = { style: "filled", icon: "failed", title: "Replay stopped", primary: { action: "retry", label: "Retry" } };

describe("Retry focus handoff", () => {
  afterEach(cleanup);

  it("takes focus from a Retry the thread switch has hidden but the browser has not yet blurred", () => {
    // Pressing Retry on the failed thread; the switch then marks that transcript inert, and focus fixup lags a frame.
    const outgoing = render(<div inert><button type="button" data-turn-end-primary="">Old Retry</button></div>);
    act(() => screen.getByRole("button", { name: "Old Retry", hidden: true }).focus());
    noteRetryFocus(RETRIED);

    render(<RestartingTurnEndNotice />);

    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();
    outgoing.unmount();
  });

  it("leaves focus where the reader put it", () => {
    render(<button type="button" data-turn-end-primary="">Old Retry</button>);
    act(() => screen.getByRole("button", { name: "Old Retry" }).focus());
    noteRetryFocus(RETRIED);
    render(<input aria-label="Elsewhere" />);
    act(() => screen.getByLabelText("Elsewhere").focus());

    render(<RestartingTurnEndNotice />);

    expect(screen.getByLabelText("Elsewhere")).toHaveFocus();
  });

  it("draws the notice the click replaced with only its status changed, so Retry does not move", () => {
    noteRetryFocus({ ...RETRIED, detail: "The input no longer matches the recording.", details: "SIGTERM" });

    render(<RestartingTurnEndNotice />);

    const region = screen.getByRole("status");
    expect(region).toHaveTextContent("Restarting replay…");
    expect(region).toHaveTextContent("The input no longer matches the recording.");
    expect(screen.queryByText("Replay stopped")).toBeNull();
    expect(screen.getByRole("button", { name: "Details" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Retry" })).toHaveAttribute("aria-disabled", "true");
  });
});

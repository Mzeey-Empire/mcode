import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PaletteMotionHost } from "../PaletteMotionHost";
import { installFakeAnimate } from "./fake-animate";

function Palette({ view }: { readonly view: "list" | "confirm" | "running" }) {
  return (
    <div data-palette-panel>
      <PaletteMotionHost viewKey={view} depth={view === "list" ? 0 : 1} glideName={null}>
        <p>{`the ${view} view`}</p>
      </PaletteMotionHost>
    </div>
  );
}

/** The views drawn in the panel: the real one, and a picture of each outgoing one still fading. */
function viewsIn(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll("[data-palette-view]")).map((view) => view.textContent ?? "");
}

describe("PaletteMotionHost", () => {
  let restore = () => {};
  afterEach(() => restore());

  it("shows one view, with no picture of the old one, where the document cannot animate", () => {
    const { container, rerender } = render(<Palette view="list" />);
    rerender(<Palette view="confirm" />);
    expect(viewsIn(container)).toEqual(["the confirm view"]);
  });

  it("lays a picture of the old view over the new one until the change ends", async () => {
    const fake = installFakeAnimate();
    restore = fake.restore;
    const { container, rerender } = render(<Palette view="list" />);
    rerender(<Palette view="confirm" />);
    expect(viewsIn(container)).toEqual(["the confirm view", "the list view"]);
    await act(async () => {
      for (const animation of fake.started) animation.finish();
    });
    expect(viewsIn(container)).toEqual(["the confirm view"]);
  });

  it("ends a change at its end state when another starts, leaving one picture and no leftovers", () => {
    const fake = installFakeAnimate();
    restore = fake.restore;
    const { container, rerender } = render(<Palette view="list" />);
    rerender(<Palette view="confirm" />);
    const firstChange = [...fake.started];
    rerender(<Palette view="running" />);
    expect(firstChange.every((animation) => animation.cancelled)).toBe(true);
    // Only the view the user was last looking at is pictured; the one from the first change is gone.
    expect(viewsIn(container)).toEqual(["the running view", "the confirm view"]);
  });

  it("leaves the panel's height and the real view to React when it ends", async () => {
    const fake = installFakeAnimate(true);
    restore = fake.restore;
    const { container, rerender } = render(<Palette view="list" />);
    rerender(<Palette view="confirm" />);
    await act(async () => {});
    expect(viewsIn(container)).toEqual(["the confirm view"]);
    expect(container.querySelector("[data-palette-panel]")?.getAttribute("data-view-motion")).toBe("ready");
  });
});

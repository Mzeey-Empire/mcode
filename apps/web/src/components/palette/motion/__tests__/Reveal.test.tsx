import { act, render } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { FadePresence, Reveal } from "../Reveal";
import { installFakeAnimate } from "./fake-animate";

function Panel({ shown, strict = false }: { readonly shown: boolean; readonly strict?: boolean }) {
  const body = (
    <div data-palette-panel data-view-motion="ready">
      {shown ? <Reveal><p>Couldn't move the thread.</p></Reveal> : null}
      {shown ? <FadePresence><button type="button">Details</button></FadePresence> : null}
    </div>
  );
  return strict ? <StrictMode>{body}</StrictMode> : body;
}

const count = (container: HTMLElement, text: string) => Array.from(container.querySelectorAll("p, button")).filter((node) => node.textContent === text).length;

describe("Reveal and FadePresence", () => {
  let restore = () => {};
  afterEach(() => restore());

  it("leave a copy of a block that goes, until its motion ends", async () => {
    const fake = installFakeAnimate();
    restore = fake.restore;
    const { container, rerender } = render(<Panel shown />);
    rerender(<Panel shown={false} />);
    expect(count(container, "Couldn't move the thread.")).toBe(1);
    expect(count(container, "Details")).toBe(1);
    await act(async () => {
      for (const animation of fake.started) animation.finish();
    });
    expect(count(container, "Couldn't move the thread.")).toBe(0);
    expect(count(container, "Details")).toBe(0);
  });

  it("leave no copy of a block that only mounted, although StrictMode runs the cleanup once", () => {
    const fake = installFakeAnimate();
    restore = fake.restore;
    const { container } = render(<Panel shown strict />);
    expect(count(container, "Couldn't move the thread.")).toBe(1);
    expect(count(container, "Details")).toBe(1);
  });
});

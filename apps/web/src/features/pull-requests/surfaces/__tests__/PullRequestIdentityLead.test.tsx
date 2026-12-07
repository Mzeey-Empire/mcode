import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PullRequestIdentityLead } from "../PullRequestIdentityLead";

const TITLE = "Keep pull request state legible across surfaces";
const REPOSITORY = "Mzeey-Empire/mcode";
const IDENTITY = { owner: "Mzeey-Empire", repository: "mcode", number: 42 };

/** Stands in for layout, which jsdom does not do: the title and repository name report the widths a test sets. */
function stubLayout(sizes: { natural: number; visible: number; repository: number }) {
  class ManualResizeObserver implements ResizeObserver {
    static readonly all: ManualResizeObserver[] = [];
    constructor(readonly callback: ResizeObserverCallback) {
      ManualResizeObserver.all.push(this);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", ManualResizeObserver);
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.textContent === TITLE ? sizes.natural : 0;
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.textContent === TITLE ? sizes.visible : 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.textContent === REPOSITORY ? sizes.repository : 0;
  });
  return () => act(() => ManualResizeObserver.all.forEach((observer) => observer.callback([], observer)));
}

function renderLead(ownRepository: string | null) {
  return render(
    <PullRequestIdentityLead identity={IDENTITY} title={TITLE} state="open" url="https://github.com/Mzeey-Empire/mcode/pull/42" ownRepository={ownRepository} />,
  );
}

describe("PullRequestIdentityLead", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("hides the thread's own repository name first when the title would be cut, and brings it back once the title fits beside it", () => {
    const sizes = { natural: 300, visible: 400, repository: 150 };
    const resize = stubLayout(sizes);
    renderLead("mzeey-empire/mcode");
    expect(screen.getByText(REPOSITORY)).toBeVisible();

    sizes.visible = 200;
    resize();
    expect(screen.queryByText(REPOSITORY)).not.toBeInTheDocument();

    // The title fits again, but not with the name beside it: the name stays away instead of flickering.
    sizes.visible = 400;
    resize();
    expect(screen.queryByText(REPOSITORY)).not.toBeInTheDocument();

    sizes.visible = 500;
    resize();
    expect(screen.getByText(REPOSITORY)).toBeVisible();
  });

  it("never hides another repository's name, however long the title", () => {
    const resize = stubLayout({ natural: 900, visible: 100, repository: 150 });
    renderLead("acme/widgets");
    resize();

    expect(screen.getByText(REPOSITORY)).toBeVisible();
  });

  it("keeps the name outside a thread, where no repository is the thread's own", () => {
    const resize = stubLayout({ natural: 900, visible: 100, repository: 150 });
    renderLead(null);
    resize();

    expect(screen.getByText(REPOSITORY)).toBeVisible();
  });
});

import { mockTransport } from "@/__tests__/mocks/transport";
import { initTransport } from "@/transport";
import { act, cleanup, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/transport", async () => ({
  ...(await vi.importActual("@/transport")),
  initTransport: vi.fn().mockResolvedValue({}),
  getTransport: () => mockTransport,
}));
vi.mock("../app/App", () => ({ App: () => <div>app shell</div> }));

/** Loads main.tsx afresh at `search`, the way the window's URL would start it. main.tsx renders on its own, so the load runs inside act. */
async function startAt(search: string): Promise<void> {
  window.history.replaceState(null, "", "/" + search);
  const root = document.createElement("div");
  root.id = "root";
  document.body.replaceChildren(root);
  vi.resetModules();
  await act(async () => {
    await import("../main");
  });
}

beforeEach(() => {
  vi.mocked(initTransport).mockClear();
});

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
});

describe("main entry surfaces", () => {
  it("draws the launch card without starting the transport or the app", async () => {
    await startAt("?surface=launch");

    expect(await screen.findByRole("region", { name: "Mcode launch window" })).toBeInTheDocument();
    expect(initTransport).not.toHaveBeenCalled();
    expect(screen.queryByText("app shell")).not.toBeInTheDocument();
  });

  it("starts the transport and the app on any other surface", async () => {
    await startAt("");

    expect(await screen.findByText("app shell")).toBeInTheDocument();
    expect(initTransport).toHaveBeenCalledTimes(1);
  });
});

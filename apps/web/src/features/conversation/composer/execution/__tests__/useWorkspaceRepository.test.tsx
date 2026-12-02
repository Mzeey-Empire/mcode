import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
import { useWorkspaceRepository } from "../useWorkspaceRepository";

vi.mock("@/transport", async () => ({
  ...(await vi.importActual("@/transport")),
  getTransport: () => mockTransport,
}));

const getRemoteUrl = () => vi.mocked(mockTransport.getRemoteUrl);

describe("useWorkspaceRepository", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getRemoteUrl().mockResolvedValue({ webUrl: "https://github.com/Acme/App", label: "app" });
  });

  it("asks nothing while no pull request is picked", async () => {
    const { result } = renderHook(() => useWorkspaceRepository("ws-1", false));
    await act(async () => {});

    expect(getRemoteUrl()).not.toHaveBeenCalled();
    expect(result.current).toBeUndefined();
  });

  it("reads the project's GitHub repository in lowercase", async () => {
    const { result } = renderHook(() => useWorkspaceRepository("ws-1", true));
    expect(result.current).toBeUndefined();
    await act(async () => {});

    expect(result.current).toBe("acme/app");
  });

  it("says null for an origin that is not on GitHub", async () => {
    getRemoteUrl().mockResolvedValue({ webUrl: null, label: "app" });
    const { result } = renderHook(() => useWorkspaceRepository("ws-1", true));
    await act(async () => {});

    expect(result.current).toBeNull();
  });

  it("stays unread when the read fails, so the server decides at Send", async () => {
    getRemoteUrl().mockRejectedValue(new Error("offline"));
    const { result } = renderHook(() => useWorkspaceRepository("ws-1", true));
    await act(async () => {});

    expect(result.current).toBeUndefined();
  });

  it("does not show one project's repository for another project", async () => {
    const { result, rerender } = renderHook(({ id }) => useWorkspaceRepository(id, true), { initialProps: { id: "ws-1" } });
    await act(async () => {});
    expect(result.current).toBe("acme/app");

    getRemoteUrl().mockReturnValue(new Promise(() => {}));
    rerender({ id: "ws-2" });

    expect(result.current).toBeUndefined();
  });
});

// @vitest-environment jsdom
import { mockTransport } from "@/__tests__/mocks/transport";
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderCatalogSnapshot } from "@mcode/contracts/providers/capability-catalog";
import type { WorkspaceFileList } from "@mcode/contracts/models/workspace-file";

const listWorkspaceFiles = vi.mocked(mockTransport.listWorkspaceFiles);
const getProviderCatalog = vi.mocked(mockTransport.getProviderCatalog);

vi.mock("@/transport", () => ({
  getTransport: () => mockTransport,
}));

beforeEach(() => {
  vi.mocked(mockTransport.listWorkspaceFiles).mockReset();
  vi.mocked(mockTransport.getProviderCatalog).mockReset();
  vi.mocked(mockTransport.refreshWorkspaceFiles).mockReset().mockResolvedValue(undefined);
});

import {
  clearFileListCache,
  useFileAutocomplete,
} from "./useFileAutocomplete";
import {
  EMPTY_PROVIDER_CATALOG_CACHE_ENTRY,
  providerCatalogCacheKey,
  useProviderCatalogStore,
} from "@/stores/providerCatalogStore";
import { useRecentPicksStore } from "@/stores/recentPicksStore";

const REQUEST = { providerId: "codex" as const, workspaceId: "workspace-1" };
const CACHED_SNAPSHOT: ProviderCatalogSnapshot = {
  providerId: "codex",
  context: { scope: "workspace", workspaceId: "workspace-1" },
  freshness: { status: "stale", fetchedAt: "2026-07-20T12:00:00.000Z", reason: "Refreshing." },
  diagnostics: [],
  entries: [],
  selectableAgents: [{
    providerId: "codex",
    nativeId: "reviewer",
    name: "reviewer",
    path: "C:/agents/reviewer.toml",
    description: "Review changes",
  }],
};

const PLUGIN_ENTRY = {
  kind: "plugin" as const,
  identity: {
    providerId: "codex" as const,
    kind: "plugin" as const,
    nativeId: "browser@openai-bundled",
  },
  name: "Browser",
  description: "Control the in-app browser",
  mentionPath: "plugin://browser@openai-bundled",
  marketplaceName: "OpenAI",
  capabilities: ["browser"],
};

describe("useFileAutocomplete async lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearFileListCache();
    useProviderCatalogStore.getState().reset();
    useRecentPicksStore.setState({ commands: [], mentions: [] });
    listWorkspaceFiles.mockResolvedValue({ paths: [], truncated: false });
    getProviderCatalog.mockResolvedValue(CACHED_SNAPSHOT);
  });

  it("remembers a mention only once it is accepted, and lists it first the next time", async () => {
    listWorkspaceFiles.mockResolvedValue({ paths: ["src/a.ts", "src/b.ts", "src/c.ts"], truncated: false });
    const { result } = renderHook(() => useFileAutocomplete({ workspaceId: "workspace-1", providerId: "codex" }));
    await act(async () => { await result.current.handleInputChange("@", 1); });
    const files = () => result.current.suggestions.filter((row) => row.kind === "file").map((row) => row.path);
    expect(files()).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
    expect(useRecentPicksStore.getState().mentions).toEqual([]);

    const picked = result.current.suggestions.find((row) => row.path === "src/c.ts");
    if (!picked) throw new Error("src/c.ts is not listed");
    act(() => { result.current.selectSuggestion(picked); });
    expect(useRecentPicksStore.getState().mentions).toEqual(["file:src/c.ts"]);

    await act(async () => { await result.current.handleInputChange("@", 1); });
    expect(files()).toEqual(["src/c.ts", "src/a.ts", "src/b.ts"]);
  });

  it("lists a picked file first in a Recent group on an empty @, and once only", async () => {
    listWorkspaceFiles.mockResolvedValue({ paths: ["src/a.ts", "src/b.ts", "src/c.ts"], truncated: false });
    const { result } = renderHook(() => useFileAutocomplete({ workspaceId: "workspace-1", providerId: "codex" }));
    await act(async () => { await result.current.handleInputChange("@", 1); });
    const unpicked = result.current.suggestions.map((row) => row.id);
    expect(result.current.suggestions.some((row) => row.group === "Recent")).toBe(false);

    const picked = result.current.suggestions.find((row) => row.path === "src/b.ts");
    if (!picked) throw new Error("src/b.ts is not listed");
    act(() => { result.current.selectSuggestion(picked); });
    await act(async () => { await result.current.handleInputChange("@", 1); });

    const rows = result.current.suggestions;
    expect(rows.map((row) => [row.group, row.id]).slice(0, 2)).toEqual([["Recent", "file:src/b.ts"], ["Agents", "agent:codex:reviewer"]]);
    expect(rows.map((row) => row.id).sort()).toEqual([...unpicked].sort());
  });

  describe("a search of several words", () => {
    const paths = ["apps/web/src/components/chat/menu-trigger.ts", "apps/web/src/components/chat/mention-filter.ts", "src/other.ts"];
    const files = (result: { current: { suggestions: { kind: string; path: string }[] } }) =>
      result.current.suggestions.filter((row) => row.kind === "file").map((row) => row.path);

    beforeEach(() => {
      listWorkspaceFiles.mockResolvedValue({ paths, truncated: false });
    });

    it("stays open across spaces and finds a file by words of its path in any order", async () => {
      const { result } = renderHook(() => useFileAutocomplete({ workspaceId: "workspace-1" }));
      await act(async () => { await result.current.handleInputChange("@chat menu trigger", 18); });

      expect(result.current.isOpen).toBe(true);
      expect(result.current.query).toBe("chat menu trigger");
      expect(files(result)).toEqual(["apps/web/src/components/chat/menu-trigger.ts"]);
    });

    it("closes on a space after a word nothing matches, and stays closed while the search grows", async () => {
      const { result } = renderHook(() => useFileAutocomplete({ workspaceId: "workspace-1" }));
      await act(async () => { await result.current.handleInputChange("@chat zzzz", 10); });
      expect(result.current.isOpen).toBe(true);

      await act(async () => { await result.current.handleInputChange("@chat zzzz ", 11); });
      expect(result.current.isOpen).toBe(false);
      await act(async () => { await result.current.handleInputChange("@chat zzzz yy", 13); });
      expect(result.current.isOpen).toBe(false);
    });

    it("closes a search nothing answers on a space even when the workspace has no files", async () => {
      listWorkspaceFiles.mockResolvedValue({ paths: [], truncated: false });
      const { result } = renderHook(() => useFileAutocomplete({ workspaceId: "workspace-1" }));
      await act(async () => { await result.current.handleInputChange("@word", 5); });
      expect(result.current.isOpen).toBe(true);

      await act(async () => { await result.current.handleInputChange("@word ", 6); });
      expect(result.current.isOpen).toBe(false);
    });

    it("keeps a search open on a space while the file list is still loading", async () => {
      let resolveFiles!: (files: WorkspaceFileList) => void;
      listWorkspaceFiles.mockReturnValueOnce(new Promise((resolve) => { resolveFiles = resolve; }));
      const { result } = renderHook(() => useFileAutocomplete({ workspaceId: "workspace-1" }));
      let first!: Promise<void>;
      let second!: Promise<void>;
      act(() => { first = result.current.handleInputChange("@word", 5); });
      act(() => { second = result.current.handleInputChange("@word ", 6); });
      expect(result.current.isOpen).toBe(true);

      await act(async () => {
        resolveFiles({ paths: ["src/word-count.ts"], truncated: false });
        await Promise.all([first, second]);
      });
      expect(result.current.isOpen).toBe(true);
    });

    it("stays open after a space when the words still match files", async () => {
      const { result } = renderHook(() => useFileAutocomplete({ workspaceId: "workspace-1" }));
      await act(async () => { await result.current.handleInputChange("@chat", 5); });
      await act(async () => { await result.current.handleInputChange("@chat ", 6); });

      expect(result.current.isOpen).toBe(true);
      expect(files(result)).toHaveLength(2);
    });

    it("starts no search from an at sign inside a word or before a space, and none runs past the line", async () => {
      const { result } = renderHook(() => useFileAutocomplete({ workspaceId: "workspace-1" }));
      await act(async () => { await result.current.handleInputChange("mail me@chat menu", 17); });
      expect(result.current.isOpen).toBe(false);
      await act(async () => { await result.current.handleInputChange("@ chat", 6); });
      expect(result.current.isOpen).toBe(false);
      await act(async () => { await result.current.handleInputChange("@chat\nmenu", 10); });
      expect(result.current.isOpen).toBe(false);
    });
  });

  it("remembers a picked agent by provider and native id", async () => {
    const { result } = renderHook(() => useFileAutocomplete({ workspaceId: "workspace-1", providerId: "codex" }));
    await act(async () => { await result.current.handleInputChange("@rev", 4); });
    const agent = result.current.suggestions[0];
    act(() => { result.current.selectSuggestion(agent); });
    expect(useRecentPicksStore.getState().mentions).toEqual(["agent:codex:reviewer"]);
  });

  it("loads workspace catalog and files without a placeholder thread for @", async () => {
    listWorkspaceFiles.mockResolvedValueOnce({ paths: ["src/app.ts"], truncated: true });

    const { result } = renderHook(() => useFileAutocomplete({
      workspaceId: "workspace-1",
      providerId: "codex",
    }));

    await act(async () => {
      await result.current.handleInputChange("@", 1);
    });

    expect(getProviderCatalog).toHaveBeenCalledWith(REQUEST);
    expect(listWorkspaceFiles).toHaveBeenCalledWith("workspace-1", undefined);
    expect(result.current.suggestions.filter((item) => item.kind === "file").map((item) => item.path)).toEqual(["src/app.ts"]);
    expect(result.current.suggestions).toContainEqual(expect.objectContaining({
      kind: "agent",
      name: "reviewer",
    }));
  });

  it("does not reopen after the user dismisses while files are loading", async () => {
    let resolveFiles!: (files: WorkspaceFileList) => void;
    listWorkspaceFiles.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFiles = resolve;
      }),
    );

    const { result } = renderHook(() =>
      useFileAutocomplete({ workspaceId: "workspace-1" }),
    );

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.handleInputChange("@", 1) as unknown as Promise<void>;
    });
    act(() => {
      result.current.dismiss();
    });

    await act(async () => {
      resolveFiles({ paths: ["src/app.ts"], truncated: false });
      await pending;
    });

    expect(result.current.isOpen).toBe(false);
    expect(result.current.suggestions).toEqual([]);
  });

  it("refreshes an open picker after the scope cache is invalidated", async () => {
    listWorkspaceFiles
      .mockResolvedValueOnce({ paths: ["src/old.ts"], truncated: false })
      .mockResolvedValueOnce({ paths: ["src/new.ts"], truncated: false });
    const { result } = renderHook(() =>
      useFileAutocomplete({ workspaceId: "workspace-1" }),
    );

    await act(async () => {
      await result.current.handleInputChange("@", 1);
    });
    expect(result.current.suggestions.map((item) => item.path)).toContain(
      "src/old.ts",
    );

    act(() => {
      clearFileListCache("workspace-1");
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.isOpen).toBe(true);
    expect(result.current.suggestions.map((item) => item.path)).toEqual([
      "src/new.ts",
    ]);
    expect(listWorkspaceFiles).toHaveBeenCalledTimes(2);
  });

  it("shows cached Codex agents before its picker reconciliation finishes", async () => {
    const key = providerCatalogCacheKey(REQUEST);
    useProviderCatalogStore.setState({
      entries: {
        [key]: {
          ...EMPTY_PROVIDER_CATALOG_CACHE_ENTRY,
          snapshot: CACHED_SNAPSHOT,
          needsRefresh: true,
        },
      },
    });
    let resolveCatalog!: (snapshot: ProviderCatalogSnapshot) => void;
    getProviderCatalog.mockReturnValueOnce(new Promise((resolve) => {
      resolveCatalog = resolve;
    }));
    const { result } = renderHook(() => useFileAutocomplete({
      workspaceId: "workspace-1",
      providerId: "codex",
    }));

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.handleInputChange("@", 1);
    });

    expect(result.current.suggestions).toContainEqual(expect.objectContaining({
      kind: "agent",
      name: "reviewer",
    }));
    expect(getProviderCatalog).toHaveBeenCalledWith(REQUEST);

    await act(async () => {
      resolveCatalog(CACHED_SNAPSHOT);
      await pending;
    });
  });

  it("reconciles changed agents while the mention picker remains open", async () => {
    const { result } = renderHook(() => useFileAutocomplete({
      workspaceId: "workspace-1",
      providerId: "codex",
    }));
    await act(async () => {
      await result.current.handleInputChange("@", 1);
    });

    act(() => {
      useProviderCatalogStore.getState().reconcile({
        request: REQUEST,
        additions: [],
        updates: [],
        removals: [],
        selectableAgents: {
          additions: [{
            providerId: "codex",
            nativeId: "scout",
            name: "scout",
            path: "C:/agents/scout.toml",
          }],
          updates: [],
          removals: [],
        },
      });
    });

    expect(result.current.isOpen).toBe(true);
    expect(result.current.suggestions.map((suggestion) => suggestion.label)).toEqual([
      "reviewer",
      "scout",
    ]);
  });

  it("exposes matching provider plugins in the mention picker", async () => {
    const pluginSnapshot = { ...CACHED_SNAPSHOT, entries: [PLUGIN_ENTRY] };
    getProviderCatalog.mockResolvedValueOnce(pluginSnapshot);
    const { result } = renderHook(() => useFileAutocomplete({
      workspaceId: "workspace-1",
      providerId: "codex",
    }));

    await act(async () => {
      await result.current.handleInputChange("@bro", 4);
    });

    expect(result.current.suggestions).toContainEqual({
      id: "plugin:codex:browser@openai-bundled",
      kind: "plugin",
      group: "Plugins",
      label: "Browser",
      name: "Browser",
      path: "plugin://browser@openai-bundled",
      description: "Control the in-app browser",
    });
  });

  it("fences a pending workspace refresh when the selected worktree cwd changes", async () => {
    let resolveWorkspaceCatalog!: (snapshot: ProviderCatalogSnapshot) => void;
    getProviderCatalog
      .mockReturnValueOnce(new Promise((resolve) => {
        resolveWorkspaceCatalog = resolve;
      }))
      .mockResolvedValueOnce({
        ...CACHED_SNAPSHOT,
        context: { scope: "path", cwd: "C:/worktrees/feature" },
        selectableAgents: [{
          providerId: "codex",
          nativeId: "worktree-agent",
          name: "worktree-agent",
          path: "C:/worktrees/feature/.codex/agents/worktree-agent.toml",
        }],
      });
    const { result, rerender } = renderHook(
      ({ cwd }: { cwd?: string }) => useFileAutocomplete({
        workspaceId: "workspace-1",
        providerId: "codex",
        cwd,
      }),
      { initialProps: { cwd: undefined } as { cwd?: string } },
    );

    let pendingWorkspaceRefresh!: Promise<void>;
    act(() => {
      pendingWorkspaceRefresh = result.current.handleInputChange("@", 1);
    });
    expect(getProviderCatalog).toHaveBeenLastCalledWith(REQUEST);

    rerender({ cwd: "C:/worktrees/feature" });
    await act(async () => {
      await result.current.handleInputChange("@", 1);
    });

    expect(getProviderCatalog).toHaveBeenLastCalledWith({
      providerId: "codex",
      cwd: "C:/worktrees/feature",
    });
    expect(result.current.suggestions).toContainEqual(expect.objectContaining({
      name: "worktree-agent",
    }));

    await act(async () => {
      resolveWorkspaceCatalog(CACHED_SNAPSHOT);
      await pendingWorkspaceRefresh;
    });
    expect(result.current.suggestions).toContainEqual(expect.objectContaining({
      name: "worktree-agent",
    }));
    expect(result.current.suggestions).not.toContainEqual(expect.objectContaining({
      name: "reviewer",
    }));
  });
});

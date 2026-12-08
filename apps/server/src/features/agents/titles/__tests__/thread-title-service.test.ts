import "reflect-metadata";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openMemoryDatabase } from "../../../../runtime/persistence/sqlite/database.js";
import { WorkspaceStore } from "../../../projects/persistence/workspace-store.js";
import { ThreadStore } from "../../../thread-control/persistence/thread-store.js";
import { sanitizeThreadTitle, ThreadTitleService } from "../thread-title-service.js";
import type { UtilityCompletion } from "../../../../shared/completion/utility-completion-service.js";

afterEach(() => vi.useRealTimers());

describe("sanitizeThreadTitle", () => {
  it.each([
    ['"Fix login failures"', "Fix login failures"],
    ["`Fix login failures`", "Fix login failures"],
    ['Title: "Fix login failures"', "Fix login failures"],
    ['"Fix login failures".', "Fix login failures"],
    ["Fix login failures.", "Fix login failures"],
    ["\n Fix login failures\nExtra explanation", "Fix login failures"],
    [" \n ", null],
    ["Title: ``", null],
    ["Repair login failures by preserving the session across browser refreshes and unexpected network outages", "Repair login failures by preserving the session across browser refreshes and"],
  ])("normalizes %j", (text, expected) => {
    expect(sanitizeThreadTitle(text)).toBe(expected);
  });
});

describe("ThreadTitleService", () => {
  it.each([
    ["seed", "Preserve login after refresh"],
    ["renamed", "My chosen title"],
    ["failure", "Fix login"],
    ["timeout", "Fix login"],
  ])("preserves the correct title for %s", async (scenario, expected) => {
    const db = openMemoryDatabase();
    try {
      const workspace = new WorkspaceStore(db).create("Fixture", "/fixture");
      const threads = new ThreadStore(db);
      const thread = threads.create(workspace.id, "Fix login", "direct", "main");
      let finish: (text: string) => void = () => {};
      const completion = {
        complete: async (): Promise<UtilityCompletion> => {
          if (scenario === "failure") throw new Error("Completion unavailable");
          const text = await new Promise<string>((resolve) => { finish = resolve; });
          return { text, provider: "claude", model: "utility" };
        },
      };
      const service = new ThreadTitleService({
        findById: (id) => threads.findById(id),
        replaceTitleIfUnchanged: async (...args) => threads.replaceTitleIfUnchanged(...args),
      }, completion, { resolve: () => { throw new Error("No active session"); } });
      if (scenario === "timeout") vi.useFakeTimers();
      const pending = service.generateInitialTitle({ threadId: thread.id, seed: "Fix login", content: "Fix login after refresh", cwd: "/fixture" });
      if (scenario === "renamed") threads.updateTitle(thread.id, "My chosen title");
      if (scenario === "timeout") await vi.advanceTimersByTimeAsync(20_000);
      else finish("Preserve login after refresh");
      await pending;
      expect(threads.findById(thread.id)?.title).toBe(expected);
      if (scenario === "timeout") {
        finish("Late generated title");
        await Promise.resolve();
        expect(threads.findById(thread.id)?.title).toBe("Fix login");
      }
    } finally {
      db.close(true);
    }
  });
});

import "reflect-metadata";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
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

describe("ThreadTitleService.generateInitialTitle", () => {
  const SEED = "Fix login";
  // One migrated database for the block: opening one per case takes seconds and times out on a loaded machine.
  let db: ReturnType<typeof openMemoryDatabase>;
  let threads: ThreadStore;
  let workspaceId: string;

  beforeAll(() => {
    db = openMemoryDatabase();
    workspaceId = new WorkspaceStore(db).create("Fixture", "/fixture").id;
    threads = new ThreadStore(db);
  });
  afterAll(() => db.close(true));

  /** A completion the test answers by hand, so it can act while generation is in flight. */
  function deferredCompletion() {
    let answer: (text: string) => void = () => {};
    const completion = {
      complete: (): Promise<UtilityCompletion> =>
        new Promise<string>((resolve) => { answer = resolve; })
          .then((text) => ({ text, provider: "claude", model: "utility" })),
    };
    return { completion, answer: (text: string) => answer(text) };
  }

  function serviceWith(completion: { complete: () => Promise<UtilityCompletion> }) {
    return new ThreadTitleService({
      findById: (id) => threads.findById(id),
      replaceTitleIfUnchanged: async (...args) => threads.replaceTitleIfUnchanged(...args),
    }, completion, { resolve: () => { throw new Error("No active session"); } }, { findById: () => undefined });
  }

  function start(service: ThreadTitleService) {
    const thread = threads.create(workspaceId, SEED, "direct", "main");
    const pending = service.generateInitialTitle({ threadId: thread.id, seed: SEED, content: "Fix login after refresh", cwd: "/fixture" });
    return { threadId: thread.id, pending };
  }

  it("replaces the seed with the generated title", async () => {
    const { completion, answer } = deferredCompletion();
    const { threadId, pending } = start(serviceWith(completion));
    answer('"Preserve login after refresh."');
    await pending;
    expect(threads.findById(threadId)?.title).toBe("Preserve login after refresh");
  });

  it("keeps a title the user set while generation ran", async () => {
    const { completion, answer } = deferredCompletion();
    const { threadId, pending } = start(serviceWith(completion));
    threads.updateTitle(threadId, "My chosen title");
    answer("Preserve login after refresh");
    await pending;
    expect(threads.findById(threadId)?.title).toBe("My chosen title");
  });

  it("keeps the seed when the utility model fails", async () => {
    const { threadId, pending } = start(serviceWith({ complete: () => Promise.reject(new Error("Completion unavailable")) }));
    await expect(pending).resolves.toBeUndefined();
    expect(threads.findById(threadId)?.title).toBe(SEED);
  });

  it("keeps the seed when the utility model answers after the timeout", async () => {
    vi.useFakeTimers();
    const { completion, answer } = deferredCompletion();
    const { threadId, pending } = start(serviceWith(completion));
    await vi.advanceTimersByTimeAsync(20_000);
    await pending;
    answer("Late generated title");
    await vi.runAllTimersAsync();
    expect(threads.findById(threadId)?.title).toBe(SEED);
  });
});

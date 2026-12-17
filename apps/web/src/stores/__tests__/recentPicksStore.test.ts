// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { useRecentPicksStore } from "../recentPicksStore";

const { recordCommand, recordMention } = useRecentPicksStore.getState();

describe("recentPicksStore", () => {
  beforeEach(() => {
    localStorage.clear();
    useRecentPicksStore.setState({ commands: [], mentions: [] });
  });

  it("lists the newest pick first and moves a repeated pick to the front", () => {
    ["plan", "review", "commit"].forEach(recordCommand);
    recordCommand("plan");
    expect(useRecentPicksStore.getState().commands).toEqual(["plan", "commit", "review"]);
  });

  it("keeps commands and mentions apart", () => {
    recordCommand("plan");
    recordMention("file:src/a.ts");
    expect(useRecentPicksStore.getState().commands).toEqual(["plan"]);
    expect(useRecentPicksStore.getState().mentions).toEqual(["file:src/a.ts"]);
  });

  it("forgets the oldest pick past 40", () => {
    const forty = Array.from({ length: 40 }, (_, index) => `file:src/${index}.ts`);
    forty.forEach(recordMention);
    recordMention("file:src/new.ts");
    const { mentions } = useRecentPicksStore.getState();
    expect(mentions).toHaveLength(40);
    expect(mentions[0]).toBe("file:src/new.ts");
    expect(mentions).not.toContain("file:src/0.ts");
  });

  it("writes the picks to storage, so a restart finds them again", async () => {
    recordCommand("plan");
    recordMention("file:src/a.ts");
    const written = localStorage.getItem("mcode-composer-recent-picks");
    if (written === null) throw new Error("the picks were not written to storage");

    // A restart: memory starts empty and only what the picks wrote is left to read.
    useRecentPicksStore.setState({ commands: [], mentions: [] });
    localStorage.setItem("mcode-composer-recent-picks", written);
    await useRecentPicksStore.persist.rehydrate();

    expect(useRecentPicksStore.getState().commands).toEqual(["plan"]);
    expect(useRecentPicksStore.getState().mentions).toEqual(["file:src/a.ts"]);
  });

  it("restores the saved picks in order, and survives a saved value that is not a list of names", async () => {
    localStorage.setItem(
      "mcode-composer-recent-picks",
      JSON.stringify({ state: { commands: ["z", "a"], mentions: "oops" }, version: 0 }),
    );
    await useRecentPicksStore.persist.rehydrate();
    expect(useRecentPicksStore.getState().commands).toEqual(["z", "a"]);
    expect(useRecentPicksStore.getState().mentions).toEqual([]);
    recordMention("agent:codex:reviewer");
    expect(useRecentPicksStore.getState().mentions).toEqual(["agent:codex:reviewer"]);
  });
});

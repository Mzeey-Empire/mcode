/**
 * Tests for the CommandRow selection indicator in SlashCommandTray.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  $createParagraphNode,
  $createTextNode,
  $getNodeByKey,
  $getRoot,
  $isTextNode,
  createEditor,
} from "lexical";
import { SlashCommandTray } from "../SlashCommandTray";
import type { Command } from "../useSlashCommand";
import { MentionNode } from "../lexical/MentionNode";
import { insertSelectedPluginMention } from "../lexical/SlashCommandPlugin";
import { extractComposerMessage } from "../lexical/cursor-utils";

// jsdom doesn't implement ResizeObserver or scrollIntoView. Capture originals
// so the polyfills are reverted after the suite to avoid leaking into other
// tests that share the same jsdom instance.
const originalResizeObserver = globalThis.ResizeObserver;
const originalScrollIntoView = Element.prototype.scrollIntoView;

beforeAll(() => {
  if (typeof window.ResizeObserver === "undefined") {
    window.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  Element.prototype.scrollIntoView = () => {};
});

afterAll(() => {
  if (originalResizeObserver === undefined) {
    // @ts-expect-error -- intentional cleanup of polyfilled global
    delete globalThis.ResizeObserver;
  } else {
    globalThis.ResizeObserver = originalResizeObserver;
  }
  Element.prototype.scrollIntoView = originalScrollIntoView;
});

/** Minimal DOMRect-like object for anchorRect. */
function makeAnchorRect(): DOMRect {
  return {
    top: 400,
    bottom: 420,
    left: 0,
    right: 320,
    width: 320,
    height: 20,
    x: 0,
    y: 400,
    toJSON() {
      return {};
    },
  };
}

const COMMANDS: Command[] = [
  { id: "command:foo", name: "foo", description: "First command", namespace: "command", capabilityKind: "providerCommand", nativeId: "foo" },
  { id: "skill:bar", name: "bar", description: "Second command", namespace: "skill", capabilityKind: "skill", nativeId: "bar" },
  { id: "mcode:baz", name: "baz", description: "Third command", namespace: "mcode", capabilityKind: "mcode", nativeId: "baz" },
];

const LONG_COMMANDS: Command[] = Array.from({ length: 25 }, (_, i) => ({
  id: `skill:${i}`,
  name: `skill-${i.toString().padStart(2, "0")}`,
  description: `Skill ${i}`,
  namespace: "skill",
  capabilityKind: "skill",
  nativeId: `skill-${i}`,
}));

function renderPopup(selectedIndex: number) {
  return render(
    <SlashCommandTray
      state={{ kind: "ready", items: COMMANDS }}
      selectedIndex={selectedIndex}
      anchorRect={makeAnchorRect()}
      onSelect={() => {}}
      onDismiss={() => {}}
      onRetry={() => {}}
    />,
  );
}

function renderStatusPopup(state: "empty" | "loading" | "error") {
  return render(
    <SlashCommandTray
      state={
        state === "error"
          ? { kind: "error", error: new Error("network failed") }
          : { kind: state }
      }
      selectedIndex={0}
      anchorRect={makeAnchorRect()}
      onSelect={() => {}}
      onDismiss={() => {}}
      onRetry={() => {}}
    />,
  );
}

function renderLongPopup() {
  return render(
    <SlashCommandTray
      state={{ kind: "ready", items: LONG_COMMANDS }}
      selectedIndex={0}
      anchorRect={makeAnchorRect()}
      onSelect={() => {}}
      onDismiss={() => {}}
      onRetry={() => {}}
    />,
  );
}

describe("SlashCommandTray selection indicator", () => {
  it("marks a lone row as selected", () => {
    render(
      <SlashCommandTray
        state={{ kind: "ready", items: COMMANDS.slice(0, 1) }}
        selectedIndex={0}
        anchorRect={makeAnchorRect()}
        onSelect={() => {}}
        onDismiss={() => {}}
        onRetry={() => {}}
      />,
    );
    const row = screen.getByRole("option", { name: /foo/ });
    expect(row).toHaveAttribute("aria-selected", "true");
  });

  it("selected row is marked aria-selected=true", () => {
    renderPopup(1);
    const selectedRow = screen.getByRole("option", { name: /bar/ });
    expect(selectedRow).toHaveAttribute("aria-selected", "true");
  });

  it("unselected rows are marked aria-selected=false", () => {
    renderPopup(1);
    const unselectedRow = screen.getByRole("option", { name: /foo/ });
    expect(unselectedRow).toHaveAttribute("aria-selected", "false");
  });

  it("moves the selection only when the pointer itself moves", () => {
    const highlighted: number[] = [];
    render(
      <SlashCommandTray
        state={{ kind: "ready", items: COMMANDS }}
        selectedIndex={0}
        anchorRect={makeAnchorRect()}
        onSelect={() => {}}
        onHighlight={(index) => highlighted.push(index)}
        onDismiss={() => {}}
        onRetry={() => {}}
      />,
    );
    const pointerMove = (row: HTMLElement, clientX: number, clientY: number) =>
      fireEvent(row, new MouseEvent("pointermove", { bubbles: true, clientX, clientY }));

    pointerMove(screen.getByRole("option", { name: /baz/ }), 10, 90);
    pointerMove(screen.getByRole("option", { name: /bar/ }), 10, 90);
    pointerMove(screen.getByRole("option", { name: /bar/ }), 10, 50);
    pointerMove(screen.getByRole("option", { name: /foo/ }), 10, 10);

    expect(highlighted).toEqual([2, 1]);
  });

  it("selects a row on click, the activation assistive tech sends", () => {
    const selected: string[] = [];
    render(
      <SlashCommandTray
        state={{ kind: "ready", items: COMMANDS }}
        selectedIndex={0}
        anchorRect={makeAnchorRect()}
        onSelect={(command) => selected.push(command.name)}
        onDismiss={() => {}}
        onRetry={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("option", { name: /bar/ }));

    expect(selected).toEqual(["bar"]);
  });

  it("sets a Recent block off from rows of its own namespace with the usual separator", () => {
    const mcode = (name: string, recent?: true): Command => ({
      id: `mcode:${name}`,
      name,
      description: `${name} command`,
      namespace: "mcode",
      capabilityKind: "mcode",
      nativeId: name,
      ...(recent ? { recent } : {}),
    });
    render(
      <SlashCommandTray
        state={{ kind: "ready", items: [mcode("plan", true), mcode("goal"), mcode("ultra")] }}
        selectedIndex={0}
        anchorRect={makeAnchorRect()}
        onSelect={() => {}}
        onDismiss={() => {}}
        onRetry={() => {}}
      />,
    );

    const separators = document.querySelectorAll("div[aria-hidden='true']");
    expect(separators).toHaveLength(1);
    expect(separators[0].previousElementSibling).toBe(screen.getByRole("option", { name: /plan/ }));
    expect(separators[0].nextElementSibling).toBe(screen.getByRole("option", { name: /goal/ }));
  });

  it("renders long skill lists as ordinary rows", () => {
    renderLongPopup();
    expect(screen.getByRole("option", { name: /skill-00/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /skill-24/ })).toBeInTheDocument();
  });

  it("inserts a selected plugin as a rich mention", async () => {
    const editor = createEditor({ nodes: [MentionNode], onError: (error) => { throw error; } });
    let triggerKey = "";
    editor.update(() => {
      const paragraph = $createParagraphNode();
      const trigger = $createTextNode("/browser");
      triggerKey = trigger.getKey();
      paragraph.append(trigger);
      $getRoot().append(paragraph);
    }, { discrete: true });
    const plugin: Command = {
      id: "plugin:browser@openai-bundled",
      name: "Browser",
      description: "Control the in-app browser",
      namespace: "skill",
      capabilityKind: "plugin",
      nativeId: "browser@openai-bundled",
      mentionPath: "plugin://browser@openai-bundled",
    };
    render(
      <SlashCommandTray
        state={{ kind: "ready", items: [plugin] }}
        selectedIndex={0}
        anchorRect={makeAnchorRect()}
        onSelect={(command) => {
          editor.update(() => {
            const trigger = $getNodeByKey(triggerKey);
            if ($isTextNode(trigger)) trigger.selectEnd();
          }, { discrete: true });
          insertSelectedPluginMention(editor, command);
        }}
        onDismiss={() => {}}
        onRetry={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("option", { name: /@Browser/ }));

    await waitFor(() => expect(extractComposerMessage(editor)).toEqual({
      text: "@Browser ",
      mentions: [{
        id: expect.any(String),
        kind: "plugin",
        label: "Browser",
        name: "Browser",
        path: "plugin://browser@openai-bundled",
        range: { start: 0, end: 8 },
      }],
    }));
  });

  it.each([
    ["empty", "No matches"],
    ["loading", "Loading commands..."],
    ["error", "Couldn't load commands: network failed"],
  ] as const)("positions the %s state above the anchor", async (state, text) => {
    renderStatusPopup(state);
    const row =
      state === "error"
        ? screen.getByRole("alert")
        : screen.getByText(text).closest('[role="status"]');
    if (row === null) throw new Error(`${state} popup row not found`);
    const popup = row.closest("[data-slash-tray]") as HTMLElement;

    const positioner = popup.parentElement as HTMLElement;

    await waitFor(() => expect(positioner).toHaveAttribute("data-side", "top"));
  });
});

describe("SlashCommandTray descriptions", () => {
  it("shows what a row says it does, or a hint at what picking it does when it says nothing", () => {
    const items: Command[] = [
      { id: "skill:a", name: "alpha", description: "", namespace: "skill", capabilityKind: "skill", nativeId: "alpha" },
      { id: "plugin:b", name: "beta", description: "", namespace: "plugin", capabilityKind: "plugin", nativeId: "beta" },
      { id: "skill:c", name: "gamma", description: "Does gamma things", namespace: "skill", capabilityKind: "skill", nativeId: "gamma" },
    ];
    render(
      <SlashCommandTray
        state={{ kind: "ready", items }}
        selectedIndex={0}
        anchorRect={makeAnchorRect()}
        onSelect={() => {}}
        onDismiss={() => {}}
        onRetry={() => {}}
      />,
    );
    expect(screen.getByRole("option", { name: /alpha/ })).toHaveTextContent("Run /alpha");
    expect(screen.getByRole("option", { name: /@beta/ })).toHaveTextContent("Use @beta");
    expect(screen.getByRole("option", { name: /gamma/ })).toHaveTextContent("Does gamma things");
  });
});

describe("SlashCommandTray matched letters", () => {
  const skill = (name: string): Command => ({
    id: `skill:${name}`,
    name,
    description: "A skill",
    namespace: "skill",
    capabilityKind: "skill",
    nativeId: name,
  });
  const plugin = (name: string): Command => ({
    id: `plugin:${name}`,
    name,
    description: "A plugin",
    namespace: "plugin",
    capabilityKind: "plugin",
    nativeId: name,
  });

  function boldRuns(optionName: RegExp): string[] {
    const row = screen.getByRole("option", { name: optionName });
    return Array.from(row.querySelectorAll("b")).map((bold) => bold.textContent ?? "");
  }

  function renderMatches(items: Command[], query: string) {
    render(
      <SlashCommandTray
        state={{ kind: "ready", items }}
        selectedIndex={0}
        anchorRect={makeAnchorRect()}
        query={query}
        onSelect={() => {}}
        onDismiss={() => {}}
        onRetry={() => {}}
      />,
    );
  }

  it("bolds the initials a query matched, one run per letter", () => {
    renderMatches([skill("verify-mcode-web")], "vmw");
    expect(boldRuns(/verify/)).toEqual(["v", "m", "w"]);
  });

  it("bolds one run for a contiguous match, whatever its case", () => {
    renderMatches([skill("verify-mcode-web")], "MCODE");
    expect(boldRuns(/verify/)).toEqual(["mcode"]);
  });

  it("bolds the letters a typo shares with the label, leaving the misplaced one plain", () => {
    renderMatches([skill("poteto-mode")], "poteot");
    expect(boldRuns(/poteto/)).toEqual(["pote", "o"]);
  });

  it("matches the label as drawn, so a plugin's @ is never bold", () => {
    renderMatches([plugin("github")], "git");
    expect(boldRuns(/github/)).toEqual(["git"]);
  });

  it("bolds the description words a name did not answer, and each name word once", () => {
    renderMatches([{ ...skill("ship"), description: "Review the diff before merge" }], "ship review");
    expect(boldRuns(/ship/)).toEqual(["ship", "Review"]);
  });

  it("does not bold a description word again when the name answered it", () => {
    renderMatches([{ ...skill("code-review"), description: "Review the code" }], "review");
    expect(boldRuns(/code-review/)).toEqual(["review"]);
  });

  it("bolds nothing for an empty query", () => {
    renderMatches([skill("verify-mcode-web")], "");
    expect(boldRuns(/verify/)).toEqual([]);
  });
});

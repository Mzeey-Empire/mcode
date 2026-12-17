import {
  compileQuery,
  FUZZY_FIELD_PENALTY,
  fuzzyRowScore,
  NO_MATCH,
  rankGroups,
  recentRanks,
  withRecentRank,
  type FuzzyField,
  type FuzzyQuery,
  type Scored,
} from "@/lib/fuzzy-match";

/**
 * Keys that open the command menu at the start of a word. `/` lists everything; a currency key is the shorter path
 * to skills and plugins only. The trigger pattern is built from this list.
 */
export const MENU_TRIGGER_KEYS = ["/", "$", "£", "₦"] as const;

/** One of {@link MENU_TRIGGER_KEYS}. */
export type MenuTriggerKey = (typeof MENU_TRIGGER_KEYS)[number];

/** Where a trigger was typed: the editor text node, the key's offset in it, and the key. */
export type TriggerAnchor = { readonly nodeKey: string; readonly start: number; readonly key: MenuTriggerKey };

/** A trigger read before the caret: its anchor, the text typed after the key, and which entries it lists. */
export type MenuTrigger = { readonly anchor: TriggerAnchor; readonly query: string; readonly scope: "all" | "skills" };

/** The menu is open on a trigger, or closed, remembering the anchor Escape closed it on. */
export type SlashMenuState =
  | { readonly status: "closed"; readonly dismissed: TriggerAnchor | null }
  | { readonly status: "open"; readonly trigger: MenuTrigger };

/**
 * What happened to the menu: the caret moved onto or off a trigger, Escape, a pick, or the editor losing focus.
 * `listsNothing` says the trigger's query matches no row, which the owner knows and the reducer does not.
 */
export type SlashMenuEvent =
  | { readonly type: "caretMoved"; readonly trigger: MenuTrigger | null; readonly listsNothing?: boolean }
  | { readonly type: "escaped" }
  | { readonly type: "picked" }
  | { readonly type: "blurred" };

const escapeForCharacterClass = (key: string) => key.replace(/[\\\]^-]/g, "\\$&");

/** A trigger key at the start of the text or after whitespace; what follows it is checked by {@link readMenuTrigger}. */
const MENU_TRIGGER_KEY_RE = new RegExp(`(^|\\s)([${MENU_TRIGGER_KEYS.map(escapeForCharacterClass).join("")}])`, "gu");

function isMenuTriggerKey(key: string): key is MenuTriggerKey {
  return MENU_TRIGGER_KEYS.some((triggerKey) => triggerKey === key);
}

/**
 * Whether `query`, the text after `key` up to the caret, is a search. "/" searches on across spaces, since a command
 * is often found by two words, but not from a space ("a / b" is not a search) and not past the line. A currency key
 * stays one word, and "$5", "£20" and "₦1,000" are money, so a digit after it leaves plain text.
 */
function isSearch(key: MenuTriggerKey, query: string): boolean {
  if (key === "/") return query === "" || (!/^\s/.test(query) && !query.includes("\n"));
  return !/\s/.test(query) && !/^\d/.test(query);
}

/**
 * Reads a menu trigger from the text before the caret in the editor text node `nodeKey`. Of several triggers on the
 * line the last is the one being typed.
 */
export function readMenuTrigger(nodeKey: string, textBeforeCaret: string): MenuTrigger | null {
  let trigger: MenuTrigger | null = null;
  for (const match of textBeforeCaret.matchAll(MENU_TRIGGER_KEY_RE)) {
    const key = match[2];
    if (!isMenuTriggerKey(key)) continue;
    const start = match.index + match[1].length;
    const query = textBeforeCaret.slice(start + key.length);
    if (!isSearch(key, query)) continue;
    trigger = { anchor: { nodeKey, start, key }, query, scope: key === "/" ? "all" : "skills" };
  }
  return trigger;
}

/**
 * What a command scores for `query`: its name as the tray shows it (after the last ":" of a plugin skill) first, then
 * the full name, so "creator" finds "anthropic-skills:skill-creator" by the name the user sees, then its description.
 */
function scoreCommand(query: FuzzyQuery, command: { readonly name: string; readonly description?: string }): number {
  const colon = command.name.lastIndexOf(":");
  const names: FuzzyField[] = colon < 0
    ? [{ text: command.name }]
    : [{ text: command.name.slice(colon + 1) }, { text: command.name, penalty: FUZZY_FIELD_PENALTY }];
  return fuzzyRowScore(query, names, command.description);
}

/**
 * The entries a trigger lists, and for a currency key only skills and plugins. A typed query of one or several words
 * keeps the entries it fuzzy-matches by name or description, best first inside each namespace, the namespace with the
 * best entry first. Of equally good entries the one picked lately comes first. With no query the order given stays,
 * except that the entries picked lately come first inside their namespace and the namespace holding the latest pick
 * first. `recent` lists the names picked lately, newest first.
 */
export function filterMenuCommands<
  T extends { readonly name: string; readonly namespace: string; readonly description?: string },
>(
  commands: readonly T[],
  { query, scope }: Pick<MenuTrigger, "query" | "scope">,
  recent: readonly string[] = [],
): T[] {
  const inScope = commands.filter((command) => (
    scope === "all" || command.namespace === "skill" || command.namespace === "plugin"
  ));
  const ranks = recentRanks(recent);
  const compiled = compileQuery(query);
  if (compiled === null) {
    // A pick that no row has any more must not regroup a list that nobody picked from.
    if (!inScope.some((command) => ranks.has(command.name))) return inScope;
    return rankGroups(groupByNamespace(inScope, (command) => ({ item: command, score: ranks.get(command.name) ?? 0 })));
  }
  return rankGroups(groupByNamespace(inScope, (command) => {
    const score = scoreCommand(compiled, command);
    return score === NO_MATCH ? null : { item: command, score: withRecentRank(score, ranks.get(command.name)) };
  }));
}

/** The scored rows of each namespace, in the order the namespaces first appear; a row scored null is left out. */
function groupByNamespace<T extends { readonly namespace: string }>(
  commands: readonly T[],
  scoreOf: (command: T) => Scored<T> | null,
): Scored<T>[][] {
  const namespaces = new Map<string, Scored<T>[]>();
  for (const command of commands) {
    const scored = scoreOf(command);
    if (scored === null) continue;
    const rows = namespaces.get(command.namespace);
    if (rows) rows.push(scored);
    else namespaces.set(command.namespace, [scored]);
  }
  return [...namespaces.values()];
}

function sameAnchor(a: TriggerAnchor, b: TriggerAnchor): boolean {
  return a.nodeKey === b.nodeKey && a.start === b.start && a.key === b.key;
}

const CLOSED: SlashMenuState = { status: "closed", dismissed: null };

/** The closed state with nothing dismissed, reusing `state` when it already is that, so owners can skip a render. */
function closedClean(state: SlashMenuState): SlashMenuState {
  return state.status === "closed" && state.dismissed === null ? state : CLOSED;
}

function onCaretMoved(state: SlashMenuState, trigger: MenuTrigger | null, listsNothing: boolean): SlashMenuState {
  if (!trigger) return closedClean(state);
  if (state.status === "closed" && state.dismissed && sameAnchor(state.dismissed, trigger.anchor)) return state;
  // A space after a word nothing answers ends the search, and more words only narrow it, so the menu would only
  // sit there empty. It stays closed like after Escape until the trigger goes.
  if (listsNothing && /\s$/.test(trigger.query)) return { status: "closed", dismissed: trigger.anchor };
  return { status: "open", trigger };
}

/**
 * Applies a menu event. Escape remembers the trigger's anchor, so the menu stays closed while the user keeps typing
 * the same search; a trigger at another anchor, or the caret leaving every trigger, forgets it.
 */
export function slashMenuReducer(state: SlashMenuState, event: SlashMenuEvent): SlashMenuState {
  switch (event.type) {
    case "caretMoved":
      return onCaretMoved(state, event.trigger, event.listsNothing === true);
    case "escaped":
      return state.status === "open" ? { status: "closed", dismissed: state.trigger.anchor } : state;
    case "picked":
    case "blurred":
      return closedClean(state);
  }
}

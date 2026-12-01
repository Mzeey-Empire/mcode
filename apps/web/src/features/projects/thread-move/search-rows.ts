import type { TargetPageList } from "@/features/conversation/composer/execution/targets/target-page-cache";

/**
 * Whether a list's rows answer what the input holds now. The input is debounced before it searches, and the cache
 * keeps the rows of the previous query on screen while the new query loads, so for a moment the rows belong to words
 * the user has already changed. Kept rows are the ones that come with no total while their list loads.
 */
export function rowsAnswerQuery(typed: string, searched: string, list: Pick<TargetPageList<unknown, unknown>, "items" | "total" | "status">): boolean {
  if (typed.trim() !== searched) return false;
  return !(list.status.kind === "loading" && list.total === null && list.items.length > 0);
}

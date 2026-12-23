import type { ReplayGeneration } from "@mcode/contracts/models/replay";

const owners = new Map<string, { tag: ReplayGeneration; fenced: boolean }>();

/** Capture immutable ownership before asynchronous replies or publications can outlive a run. */
export function providerReplayGeneration(threadId: string): ReplayGeneration | undefined { return owners.get(threadId)?.tag; }

/** Register fresh thread identities without reassigning an old family's generation. */
export function bindProviderReplayGeneration(threadId: string, tag: ReplayGeneration): void {
  if (!owners.has(threadId)) owners.set(threadId, { tag, fenced: [...owners.values()].some((owner) =>
    owner.tag.fixtureId === tag.fixtureId && owner.tag.generation === tag.generation && owner.fenced) });
}

/** Fence publications before process cancellation can produce final adapter events. */
export function fenceProviderReplayGeneration(tag: ReplayGeneration): void {
  for (const owner of owners.values()) {
    if (owner.tag.fixtureId === tag.fixtureId && owner.tag.generation === tag.generation) owner.fenced = true;
  }
}

/** Late canonical and UI publications from retired families must never escape teardown. */
export function providerReplayPublicationAllowed(threadId: string): boolean { return !owners.get(threadId)?.fenced; }

/** Release generation ownership only after its family has been torn down and deleted. */
export function retireProviderReplayGeneration(threadIds: string[]): number {
  for (const id of threadIds) owners.delete(id);
  return owners.size;
}

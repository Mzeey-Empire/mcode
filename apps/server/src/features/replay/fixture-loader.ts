import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import { ReplayFixtureV1Schema, type ReplayFixtureV1 } from "@mcode/contracts/models/replay";

/** Loads only committed JSON fixtures, validating each complete family before initialization. */
export async function loadReplayFixtures(directory: string): Promise<ReplayFixtureV1[]> {
  const names = (await NodeFSPromises.readdir(directory)).filter((name) => name.endsWith(".json")).sort();
  const fixtures: ReplayFixtureV1[] = [];
  const ids = new Set<string>();
  for (const name of names) {
    const json: unknown = JSON.parse(await NodeFSPromises.readFile(NodePath.join(directory, name), "utf8"));
    const fixture = ReplayFixtureV1Schema().parse(json);
    if (ids.has(fixture.id)) throw new Error("Duplicate replay fixture");
    ids.add(fixture.id);
    fixtures.push(fixture);
  }
  return fixtures;
}

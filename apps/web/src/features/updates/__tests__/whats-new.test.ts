import { describe, expect, it } from "vitest";
import { decideWhatsNew } from "../whats-new";

const decide = (seen: string | null, previous: string | null, acknowledged = false) =>
  decideWhatsNew({ seen, previous, current: "0.14.0", acknowledged });

describe("decideWhatsNew", () => {
  it.each([
    ["a fresh install", null, null],
    ["a relaunch of the same version", null, "0.14.0"],
  ])("records the version without showing the pill for %s when nothing was recorded", (_name, seen, previous) => {
    expect(decide(seen, previous)).toEqual({ show: false, record: true });
  });

  it("shows the pill for an update when nothing was recorded", () => {
    expect(decide(null, "0.13.0")).toEqual({ show: true, record: false });
  });

  it("shows the pill while the recorded version is older, even on a relaunch", () => {
    expect(decide("0.13.0", "0.14.0")).toEqual({ show: true, record: false });
  });

  it("shows nothing after these notes were seen, even when the window reloads in the launch that updated", () => {
    expect(decide("0.14.0", "0.13.0")).toEqual({ show: false, record: false });
  });

  it("shows nothing when the notes were seen and the previous launch ran the same version", () => {
    expect(decide("0.14.0", "0.14.0")).toEqual({ show: false, record: false });
  });

  it("treats a missing previous version as unknown, not different", () => {
    expect(decide("0.14.0", null)).toEqual({ show: false, record: false });
  });

  it("shows nothing once the card was opened and closed", () => {
    expect(decide("0.13.0", "0.13.0", true)).toEqual({ show: false, record: false });
  });
});

import { describe, expect, it } from "vitest";
import { decideWhatsNew } from "../whats-new";

const decide = (seen: string | null, freshInstall: boolean, acknowledged = false) =>
  decideWhatsNew({ seen, freshInstall, current: "0.14.0", acknowledged });

describe("decideWhatsNew", () => {
  it("records the version without showing the pill on a fresh install", () => {
    expect(decide(null, true)).toEqual({ show: false, record: true });
  });

  it("shows the pill on an existing user's first update, when nothing was ever recorded", () => {
    expect(decide(null, false)).toEqual({ show: true, record: false });
  });

  it("shows the pill while the recorded version is older, even on a relaunch", () => {
    expect(decide("0.13.0", false)).toEqual({ show: true, record: false });
    expect(decide("0.13.0", true)).toEqual({ show: true, record: false });
  });

  it("shows nothing once the running version's notes were seen, even when the window reloads in the launch that updated", () => {
    expect(decide("0.14.0", false)).toEqual({ show: false, record: false });
  });

  it("shows nothing once the card was opened and closed", () => {
    expect(decide(null, false, true)).toEqual({ show: false, record: false });
    expect(decide("0.13.0", false, true)).toEqual({ show: false, record: false });
  });
});

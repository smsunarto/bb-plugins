import { expect, test } from "vitest";
import { crewWaitingOn, formatElapsed } from "./crew-activity.ts";

test("whose move: the user for needs-input, the Captain once an idle crew reported since its tell", () => {
  expect(crewWaitingOn({ state: "needs-input" })).toBe("user");
  expect(crewWaitingOn({ state: "idle", since: 10, reportedAt: 10 })).toBe("captain");
  expect(crewWaitingOn({ state: "idle", since: 20, reportedAt: 10 })).toBeNull();
  expect(crewWaitingOn({ state: "idle", since: null, reportedAt: null })).toBeNull();
  expect(crewWaitingOn({ state: "working", since: 10, reportedAt: 10 })).toBeNull();
  // An older server sends neither field.
  expect(crewWaitingOn({ state: "idle" })).toBeNull();
});

test("elapsed reads in seconds, then minutes and seconds, then hours and minutes", () => {
  expect(formatElapsed(-5)).toBe("0s");
  expect(formatElapsed(45_000)).toBe("45s");
  expect(formatElapsed(4 * 60_000 + 5_000)).toBe("4m 05s");
  expect(formatElapsed(2 * 3_600_000 + 5 * 60_000)).toBe("2h 05m");
  expect(formatElapsed(3 * 86_400_000)).toBe("3d");
});

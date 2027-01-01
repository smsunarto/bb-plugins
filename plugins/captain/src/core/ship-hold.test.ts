import { expect, test } from "vite-plus/test";
import { makeShipChecks, makeShipSummary } from "../../test/app-fixtures.ts";
import { shipHold, shipOver, type ShipReviewResult, type ShipSummary } from "./ship.ts";

const OPEN_PR = makeShipSummary().pr!;
const NO_CHECKS = makeShipChecks({ status: "none", passed: 0, items: [] });

const review = (
  summary: Partial<ShipSummary> = {},
  rest: Partial<ShipReviewResult> = {},
): ShipReviewResult => ({
  summary: makeShipSummary(summary),
  unavailableReason: null,
  liveHead: "matched",
  ...rest,
});

test.each<[string, ShipReviewResult]>([
  ["a reviewed pull request with passed checks", review()],
  ["a draft: most changes ship from one", review({ pr: { ...OPEN_PR, state: "draft" } })],
  ["a direct ship with no CI", review({ path: "direct", pr: null, checks: NO_CHECKS })],
])("ships on one click: %s", (_name, input) => {
  expect(shipHold(input)).toBeNull();
});

test.each<[string, string, ShipReviewResult]>([
  ["no snapshot", "Couldn’t load", review({}, { summary: null })],
  ["a read that failed", "Couldn’t load", review({}, { unavailableReason: "GitHub is down" })],
  ["a snapshot that failed", "Couldn’t load", review({ unavailableReason: "no compare" })],
  ["no review", "Not reviewed", review({ verdict: null })],
  ["a skipped review", "Review skipped", review({ verdict: "skipped" })],
  ["running checks", "Checks running", review({ checks: makeShipChecks({ status: "pending" }) })],
  ["checks from an old read", "Checks not read", review({ checksStale: true })],
  [
    "checks nobody could read",
    "Checks not read",
    review({ checks: makeShipChecks({ status: "unavailable" }) }),
  ],
  ["a head nobody could read", "Commit not checked", review({}, { liveHead: "unknown" })],
  ["an older server that names no head", "Commit not checked", review({}, { liveHead: undefined })],
  ["a pull request before its checks start", "No checks yet", review({ checks: NO_CHECKS })],
  ["a pull request that is gone", "No pull request", review({ pr: null })],
])("needs a look first: %s", (_name, reason, input) => {
  expect(shipHold(input)).toEqual({ reason, failed: false });
});

test.each<[string, string, ShipReviewResult]>([
  ["a commit after the review", "New commit", review({}, { liveHead: "moved" })],
  [
    "a commit the snapshot saw",
    "New commit",
    review({ headMoved: { currentHead: "e".repeat(40), source: "pr" } }),
  ],
  ["a merged one", "Already merged", review({ pr: { ...OPEN_PR, state: "merged" } })],
  ["a closed one", "Already closed", review({ pr: { ...OPEN_PR, state: "closed" } })],
])("can no longer ship, whatever else speaks against it: %s", (_name, reason, input) => {
  const over = { reason, over: true };
  expect(shipHold(input)).toEqual(over);
  expect(shipHold(input, true)).toEqual(over);
  expect(shipHold({ ...input, unavailableReason: "GitHub is down" })).toEqual(over);
  const failed = makeShipChecks({ status: "failed", failed: 1 });
  expect(shipHold({ ...input, summary: { ...input.summary!, checks: failed } })).toEqual(over);
});

test("a blocker speaks before what the review found", () => {
  const failed = review({ checks: makeShipChecks({ status: "failed", failed: 1 }) });
  for (const input of [review(), failed, review({}, { summary: null })])
    expect(shipHold(input, true)?.reason).toBe("Blocker");
});

test.each([
  [1, "1 check failed"],
  [2, "2 checks failed"],
])("%i failed says so, in the color of a failure", (failed, reason) => {
  const checks = makeShipChecks({ status: "failed", failed });
  expect(shipHold(review({ checks }))).toEqual({ reason, failed: true });
});

test.each<[string, boolean, ShipReviewResult]>([
  ["a change that passed", false, review()],
  ["failed checks", false, review({ checks: makeShipChecks({ status: "failed", failed: 1 }) })],
  ["no snapshot", false, review({}, { summary: null })],
  ["a new commit with no snapshot", true, review({}, { summary: null, liveHead: "moved" })],
  ["a closed pull request", true, review({ pr: { ...OPEN_PR, state: "closed" } })],
  [
    "a merged one nobody reviewed",
    true,
    review({ verdict: null, pr: { ...OPEN_PR, state: "merged" } }),
  ],
  [
    "a direct ship, whatever a pull request says",
    false,
    review({ path: "direct", pr: { ...OPEN_PR, state: "closed" } }),
  ],
])("whether Ship can lead nowhere, for %s: %s", (_name, nowhere, input) => {
  expect(shipOver(input.summary, input.liveHead) !== null).toBe(nowhere);
});

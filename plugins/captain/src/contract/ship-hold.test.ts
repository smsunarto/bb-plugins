import { expect, test } from "vitest";
import { makeShipChecks, makeShipSummary } from "../../test/app-fixtures.ts";
import { shipHold, type ShipReviewResult, type ShipSummary } from "./ship.ts";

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
  ["a commit after the review", "New commit", review({}, { liveHead: "moved" })],
  [
    "a commit the snapshot saw",
    "New commit",
    review({ headMoved: { currentHead: "e".repeat(40), source: "pr" } }),
  ],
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
  ["a merged one", "Already merged", review({ pr: { ...OPEN_PR, state: "merged" } })],
  ["a closed one", "Already closed", review({ pr: { ...OPEN_PR, state: "closed" } })],
])("needs a look first: %s", (_name, reason, input) => {
  expect(shipHold(input)).toEqual({ reason, failed: false });
});

test.each([
  [1, "1 check failed"],
  [2, "2 checks failed"],
])("%i failed says so, in the color of a failure", (failed, reason) => {
  const checks = makeShipChecks({ status: "failed", failed });
  expect(shipHold(review({ checks }))).toEqual({ reason, failed: true });
});

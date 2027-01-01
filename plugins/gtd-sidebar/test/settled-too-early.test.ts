/**
 * Replays of threads the merge rule archived with questions and pull requests
 * still open. Written against the service's public surface only, so the same
 * file runs on the build that archived them.
 */
import assert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createAutoSettleService } from "../lib/auto-settle.ts";
import {
  ARCHIVED_AT,
  DAY_MS,
  familyWith,
  pastWorld,
  stack,
  umbrella,
  undeployed,
  type PastFamily,
} from "./settled-too-early.fixtures.ts";

/** `onPrMerge` is the retired setting, on as it was; builds without the rule ignore it. */
const config = { idleDays: 7, onPrMerge: true };
const quietLog = { info() {}, warn() {}, error() {}, debug() {} };

/** Two sweeps a day apart, starting at `at`; returns every thread archived. */
async function sweepTwice(family: PastFamily, at: number): Promise<string[]> {
  const { archived, sdk } = pastWorld(family);
  let now = at;
  const bb = { sdk, log: quietLog } as unknown as BbPluginApi;
  const { sweep } = createAutoSettleService({
    bb,
    now: () => now,
    readConfig: async () => config,
    readSnoozes: () => [],
    readAutoSettleOverrides: () => new Map(),
    readBlockedIds: () => new Set(),
  });
  await sweep();
  now += DAY_MS;
  await sweep();
  return archived;
}

/** The same family once the user has opened every thread in it. */
const read = (family: PastFamily): PastFamily => ({
  ...family,
  threads: family.threads.map((thread) => ({
    ...thread,
    lastReadAt: ARCHIVED_AT,
  })) as PastFamily["threads"],
});

const unfinishedChildren: [string, PastFamily][] = [
  ["unread", familyWith({ latestAttentionAt: ARCHIVED_AT - DAY_MS / 12 })],
  ["asking a question", familyWith({ reply: "## Your turn\n\nPick a layout." })],
  ["holding an open pull request", familyWith({ change: "open" })],
  ["naming an open pull request", familyWith({ reply: '::source-control{pr="acme/client#31"}' })],
];

describe("threads the merge rule settled too early", () => {
  for (const family of [umbrella, stack, undeployed]) {
    it(`keeps ${family.name} at the minute it was archived`, async () => {
      assert.deepEqual(await sweepTwice(family, ARCHIVED_AT), []);
    });
    it(`keeps ${family.name} after eight idle days`, async () => {
      assert.deepEqual(await sweepTwice(family, ARCHIVED_AT + 8 * DAY_MS), []);
    });
    it(`keeps ${family.name} after eight idle days, read`, async () => {
      assert.deepEqual(await sweepTwice(read(family), ARCHIVED_AT + 8 * DAY_MS), []);
    });
  }

  for (const [what, family] of unfinishedChildren) {
    it(`keeps a finished thread whose only subthread is ${what}`, async () => {
      assert.deepEqual(await sweepTwice(family, ARCHIVED_AT), []);
      assert.deepEqual(await sweepTwice(family, ARCHIVED_AT + 8 * DAY_MS), []);
    });
  }

  it("settles the same family once nothing in it is open", async () => {
    assert.deepEqual(await sweepTwice(familyWith({}), ARCHIVED_AT + 8 * DAY_MS), [
      "thr_root",
      "thr_child",
    ]);
  });
});

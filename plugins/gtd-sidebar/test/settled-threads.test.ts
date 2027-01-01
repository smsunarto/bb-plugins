import assert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import type { PluginSidebarThread, PluginSidebarThreadsState } from "@get-bb/plugin-sdk/app";
import { lineageOf, unreadAncestorIds, type LineageLookup } from "../lib/lineage.ts";
import {
  isOwnWork,
  isShelvedThread,
  isWithinSettledWindow,
  needsOlderArchivePage,
  SETTLED_WINDOW_MS,
} from "../lib/settled-threads.ts";
import { makeSidebarThread } from "./helpers.ts";

const now = 10 * SETTLED_WINDOW_MS;

const thread = (overrides: Partial<PluginSidebarThread> = {}) =>
  makeSidebarThread({ projectId: "proj_1", title: "A thread", ...overrides });

function settled(id: string, archivedAt: number): PluginSidebarThread {
  return thread({ id, isArchived: true, archivedAt });
}

function archive(
  overrides: Partial<NonNullable<PluginSidebarThreadsState["experimental_archived"]>> = {},
): NonNullable<PluginSidebarThreadsState["experimental_archived"]> {
  return {
    status: "ready",
    hasNextPage: true,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    fetchNextPage: async () => {},
    ...overrides,
  };
}

describe("isWithinSettledWindow", () => {
  it("keeps an archive from inside the window", () => {
    assert.equal(isWithinSettledWindow(now - 1, now), true);
    assert.equal(isWithinSettledWindow(now - SETTLED_WINDOW_MS + 1, now), true);
  });

  // The archive stays; only the drawing stops.
  it("drops an archive older than the window", () => {
    assert.equal(isWithinSettledWindow(now - SETTLED_WINDOW_MS, now), false);
    assert.equal(isWithinSettledWindow(now - SETTLED_WINDOW_MS - 1, now), false);
  });

  // A clock that moved must not swallow a settle the user just made.
  it("keeps an archive stamped in the future", () => {
    assert.equal(isWithinSettledWindow(now + SETTLED_WINDOW_MS, now), true);
  });

  it("defaults to a 24-hour window", () => {
    const reference = Date.UTC(2026, 0, 2, 12, 0, 0);
    assert.equal(isWithinSettledWindow(Date.UTC(2026, 0, 1, 12, 1, 0), reference), true);
    assert.equal(isWithinSettledWindow(Date.UTC(2026, 0, 1, 11, 59, 0), reference), false);
  });
});

describe("isShelvedThread", () => {
  it("keeps every active thread", () => {
    assert.equal(isShelvedThread(thread(), now), true);
    assert.equal(isShelvedThread(thread({ archivedAt: 1 }), now), true);
  });

  it("keeps a settle inside the window and drops an older one", () => {
    assert.equal(isShelvedThread(settled("recent", now - 1), now), true);
    assert.equal(isShelvedThread(settled("old", now - SETTLED_WINDOW_MS), now), false);
  });

  it("drops an archived thread bb reports without a stamp", () => {
    assert.equal(isShelvedThread(thread({ isArchived: true, archivedAt: null }), now), false);
  });
});

describe("isOwnWork", () => {
  const captainIds = new Set(["roster-captain"]);
  const automationIds = new Set(["shelved"]);
  /** Ids given as null are deleted; ids left out were never read. */
  function shows(chain: readonly (PluginSidebarThread | string)[], deleted: string[] = []) {
    const known = new Map<string, PluginSidebarThread>();
    const linked = chain.map((entry, index) => {
      const parent = chain[index + 1];
      const parentThreadId =
        parent === undefined ? null : typeof parent === "string" ? parent : parent.id;
      return typeof entry === "string" ? null : { ...entry, parentThreadId };
    });
    for (const entry of linked) if (entry !== null) known.set(entry.id, entry);
    const lookup: LineageLookup = (id) =>
      known.get(id) ?? (deleted.includes(id) ? null : undefined);
    return isOwnWork(linked[0]!, lookup, captainIds, automationIds);
  }
  const from = (id: string, originPluginId: string | null = null, more = {}) =>
    thread({ id, originPluginId, ...more });

  it("keeps threads the user started, whichever plugin passed the click on", () => {
    for (const origin of [null, "t3-composer", "source-control", "linear-agent", "scott-tasks"]) {
      assert.equal(shows([from("mine", origin)]), true, String(origin));
    }
    assert.equal(shows([from("child"), from("middle"), from("root", "t3-composer")]), true);
  });

  it("leaves out a Captain and everything under one, at any depth", () => {
    assert.equal(shows([from("captain", "captain")]), false);
    assert.equal(shows([from("roster-captain")]), false);
    assert.equal(shows([from("crew", "captain"), from("captain", "captain")]), false);
    assert.equal(shows([from("helper"), from("captain", "captain")]), false);
    assert.equal(
      shows([from("deep"), from("helper"), from("crew", "captain"), from("roster-captain")]),
      false,
    );
    // The crew's own stamp settles it without the Captain.
    assert.equal(shows([from("crew", "captain"), "unread"]), false);
    assert.equal(shows([from("crew", "captain"), "deleted"], ["deleted"]), false);
  });

  it("leaves out families that started by themselves, decided by their root", () => {
    assert.equal(shows([from("canvas", "game-studio")]), false);
    assert.equal(shows([from("helper"), from("canvas", "game-studio")]), false);
    assert.equal(shows([from("review", "slopcop")]), false);
    assert.equal(shows([from("run", "automations")]), false);
    assert.equal(shows([from("shelved")]), false);
    assert.equal(shows([from("follow-up"), from("review", "slopcop")]), false);
    assert.equal(shows([from("helper"), from("shelved")]), false);
    // Nested under the user's work, they are part of it.
    assert.equal(shows([from("canvas", "game-studio"), from("mine")]), true);
    assert.equal(shows([from("review", "slopcop"), from("mine")]), true);
    assert.equal(shows([from("shelved"), from("mine")]), true);
    // With its parent deleted, the review is a root.
    assert.equal(shows([from("review", "slopcop"), "deleted"], ["deleted"]), false);
  });

  it("keeps a thread whose origin or ancestors can't be read", () => {
    assert.equal(shows([from("mine"), "unread"]), true);
    assert.equal(shows([from("mine"), "deleted"], ["deleted"]), true);
    assert.equal(shows([from("review", "slopcop"), "unread"]), true);
    assert.equal(shows([{ ...from("old"), originPluginId: undefined as never }]), true);
    const looped = from("a", null, { parentThreadId: "b" });
    const other = from("b", "slopcop", { parentThreadId: "a" });
    const lookup: LineageLookup = (id) => (id === "a" ? looped : other);
    assert.equal(isOwnWork(looped, lookup, captainIds, automationIds), true);
  });

  it("treats a fork as the start of its own family", () => {
    const fork = from("fork", null, { originKind: "fork" });
    assert.equal(shows([fork, from("captain", "captain")]), true);
    assert.equal(shows([from("child"), fork, from("captain", "captain")]), true);
  });
});

describe("lineage", () => {
  it("names each unread parent once, and none once bb says it is gone", () => {
    const parent = thread({ id: "parent", parentThreadId: "old" });
    const threads = [
      thread({ id: "a", parentThreadId: "old" }),
      thread({ id: "b", parentThreadId: "parent" }),
      thread({ id: "c", parentThreadId: "gone" }),
      thread({ id: "d" }),
    ];
    const lookup: LineageLookup = (id) =>
      id === "parent" ? parent : id === "gone" ? null : undefined;
    assert.deepEqual(unreadAncestorIds(threads, lookup), ["old"]);
    assert.deepEqual(lineageOf(threads[2]!, lookup), {
      ancestors: [],
      stoppedAt: null,
    });
  });
});

describe("needsOlderArchivePage", () => {
  it("counts threads the shelf leaves out, so a page of crew still ends the paging", () => {
    const crew = (id: string, archivedAt: number) => ({
      ...settled(id, archivedAt),
      originPluginId: "captain",
      parentThreadId: "captain",
    });
    assert.equal(needsOlderArchivePage([crew("a", now - 1)], archive(), now), true);
    assert.equal(
      needsOlderArchivePage(
        [crew("a", now - 1), crew("b", now - SETTLED_WINDOW_MS)],
        archive(),
        now,
      ),
      false,
    );
  });

  it("asks for more while every loaded archive is still on the shelf", () => {
    assert.equal(needsOlderArchivePage([thread(), settled("a", now - 1)], archive(), now), true);
    assert.equal(needsOlderArchivePage([thread()], archive(), now), true);
  });

  it("stops once an archive older than the window has been seen", () => {
    const threads = [settled("a", now - 1), settled("b", now - SETTLED_WINDOW_MS)];
    assert.equal(needsOlderArchivePage(threads, archive(), now), false);
  });

  it("stops at the end of the archive", () => {
    assert.equal(needsOlderArchivePage([], archive({ hasNextPage: false }), now), false);
  });

  it("leaves a page in flight, a failed page, and a loading list alone", () => {
    assert.equal(needsOlderArchivePage([], archive({ isFetchingNextPage: true }), now), false);
    assert.equal(needsOlderArchivePage([], archive({ isFetchNextPageError: true }), now), false);
    assert.equal(needsOlderArchivePage([], archive({ status: "loading" }), now), false);
    assert.equal(needsOlderArchivePage([], archive({ status: "error" }), now), false);
  });

  it("does nothing when the archive was not requested", () => {
    assert.equal(needsOlderArchivePage([settled("a", now - 1)], null, now), false);
  });
});

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "bun:test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { CAPTAIN_RUNNING_PLUGINS, installReactDom, makeSidebarThread } from "./helpers.ts";

installReactDom();
const { act, cleanup, waitFor } = await import("@testing-library/react");
const { installTestPluginRuntime, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { createElement, useLayoutEffect } = await import("react");
const { disposeCaptainAvailability, HIDDEN_CAPTAINS_CACHE_KEY, useCaptainRoster } =
  await import("../hooks/use-captain.ts");

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  disposeCaptainAvailability();
  localStorage.clear();
});

const thread = (id: string, overrides: Partial<PluginSidebarThread> = {}) =>
  makeSidebarThread(id, {
    projectId: "proj-1",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    latestAttentionAt: 1_700_000_000_000,
    ...overrides,
  });

function mountRoster({
  threads,
  captainRunning,
  captainIds,
  hiddenIds = [],
  counts = 2,
}: {
  threads: readonly PluginSidebarThread[];
  captainRunning: boolean;
  captainIds: readonly string[];
  hiddenIds?: readonly string[];
  counts?: number;
}) {
  let captainsCalls = 0;
  let needsYouCalls = 0;
  let latestRefetch: (() => Promise<void>) | null = null;

  function Probe({ rows }: { rows: readonly PluginSidebarThread[] }) {
    const roster = useCaptainRoster(rows);
    useLayoutEffect(() => {
      latestRefetch = roster.refetch;
    }, [roster.refetch]);
    return createElement(
      "output",
      {
        "data-available": String(roster.available),
        "data-needs-you": JSON.stringify(roster.needsYou),
        "data-hidden": [...roster.hiddenIds].join(","),
        "data-shelved": [...roster.shelvedIds].join(","),
      },
      [...roster.captainIds].join(","),
    );
  }

  const slot = renderSlot(
    { component: Probe },
    { rows: threads },
    {
      pluginId: "gtd-sidebar",
      sdk: {
        plugins: {
          list: async () => ({
            plugins: captainRunning ? CAPTAIN_RUNNING_PLUGINS : [],
          }),
        },
        subscribe: () => () => {},
      } as never,
      rpc: {
        captains: async () => {
          captainsCalls += 1;
          return { ids: [...captainIds] };
        },
        hiddenCaptains: async () => ({ ids: [...hiddenIds] }),
        needsYou: async ({ keys }: { keys: string[] }) => {
          needsYouCalls += 1;
          return Object.fromEntries(keys.map((key) => [key, counts]));
        },
      } as never,
    },
  );

  return {
    slot,
    get captainsCalls() {
      return captainsCalls;
    },
    get needsYouCalls() {
      return needsYouCalls;
    },
    refetch: async () => {
      assert.ok(latestRefetch);
      await latestRefetch();
    },
  };
}

describe("useCaptainRoster refetch gate (L12)", () => {
  it("is a no-op when Captain is unavailable", async () => {
    const view = mountRoster({
      threads: [thread("cap-1", { originPluginId: "captain" })],
      captainRunning: false,
      captainIds: ["cap-1"],
    });
    await act(async () => {
      await view.refetch();
    });
    assert.equal(view.captainsCalls, 0);
    assert.equal(view.needsYouCalls, 0);
  });

  it("refetches captains only (not needsYou) when Captain is running with no active keys", async () => {
    const view = mountRoster({
      threads: [thread("t1")],
      captainRunning: true,
      captainIds: [],
    });
    await waitFor(() => assert.equal(view.captainsCalls, 1));
    assert.equal(view.needsYouCalls, 0);

    await act(async () => {
      await view.refetch();
    });
    await waitFor(() => assert.equal(view.captainsCalls, 2));
    assert.equal(view.needsYouCalls, 0);
  });

  it("refetches both captains and needsYou when Captain is running with active Captain keys", async () => {
    const view = mountRoster({
      threads: [thread("cap-1", { originPluginId: "captain" })],
      captainRunning: true,
      captainIds: ["cap-1"],
    });
    await waitFor(() => {
      assert.equal(view.captainsCalls, 1);
      assert.equal(view.needsYouCalls, 1);
    });

    await act(async () => {
      await view.refetch();
    });
    await waitFor(() => {
      assert.equal(view.captainsCalls, 2);
      assert.equal(view.needsYouCalls, 2);
    });
  });
});

describe("useCaptainRoster hidden Captains", () => {
  const attr = (view: ReturnType<typeof mountRoster>, name: string) =>
    view.slot.container.querySelector("output")?.getAttribute(name);
  const stored = () => JSON.parse(localStorage.getItem(HIDDEN_CAPTAINS_CACHE_KEY) ?? "null");

  it("shelves a hidden Captain once its Needs you count is confirmed 0, and keeps a copy", async () => {
    const view = mountRoster({
      threads: [thread("thr_a", { originPluginId: "captain" })],
      captainRunning: true,
      captainIds: ["thr_a"],
      hiddenIds: ["thr_a"],
      counts: 0,
    });
    await waitFor(() => assert.equal(attr(view, "data-shelved"), "thr_a"));
    assert.equal(attr(view, "data-hidden"), "thr_a");
    assert.deepEqual(stored(), { ids: ["thr_a"], counts: { thr_a: 0 } });
  });

  it("keeps a hidden Captain with an open ask in the main list through a reload", async () => {
    const first = mountRoster({
      threads: [thread("thr_a", { originPluginId: "captain" })],
      captainRunning: true,
      captainIds: ["thr_a"],
      hiddenIds: ["thr_a"],
      counts: 1,
    });
    await waitFor(() => assert.deepEqual(stored(), { ids: ["thr_a"], counts: { thr_a: 1 } }));
    assert.equal(attr(first, "data-shelved"), "");
    cleanup();
    disposeCaptainAvailability();

    // Reload with Captain not answering: the copy keeps it out of Shelved.
    const reloaded = mountRoster({
      threads: [thread("thr_a", { originPluginId: "captain" })],
      captainRunning: false,
      captainIds: [],
    });
    assert.equal(attr(reloaded, "data-hidden"), "thr_a");
    assert.equal(attr(reloaded, "data-shelved"), "");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    assert.equal(attr(reloaded, "data-shelved"), "");
  });

  it("draws the cached Shelved placement before Captain answers, and Captain's answer replaces it", async () => {
    localStorage.setItem(
      HIDDEN_CAPTAINS_CACHE_KEY,
      JSON.stringify({ ids: ["thr_a", 7, "junk"], counts: { thr_a: 0, junk: 0, thr_b: -1 } }),
    );
    const online = mountRoster({
      threads: [thread("thr_a", { originPluginId: "captain" })],
      captainRunning: true,
      captainIds: ["thr_a"],
      hiddenIds: [],
    });
    assert.equal(attr(online, "data-shelved"), "thr_a");
    await waitFor(() => assert.equal(attr(online, "data-hidden"), ""));
    assert.equal(attr(online, "data-shelved"), "");
    assert.deepEqual(stored(), { ids: [], counts: {} });
  });

  it("reads the first build's plain-array copy as ids with no counts", () => {
    localStorage.setItem(HIDDEN_CAPTAINS_CACHE_KEY, JSON.stringify(["thr_a"]));
    const view = mountRoster({
      threads: [thread("thr_a", { originPluginId: "captain" })],
      captainRunning: false,
      captainIds: [],
    });
    assert.equal(attr(view, "data-hidden"), "thr_a");
    // No confirmed count yet, so it stays in the main list.
    assert.equal(attr(view, "data-shelved"), "");
  });
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "bun:test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

if (process.env.GTD_CAPTAIN_REFETCH_TEST_CHILD !== "1") {
  it("useCaptainRoster refetch gate passes the isolated React suite", () => {
    const child = spawnSync(
      process.execPath,
      ["test", "--timeout=30000", fileURLToPath(import.meta.url)],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        env: { ...process.env, GTD_CAPTAIN_REFETCH_TEST_CHILD: "1" },
        encoding: "utf8",
      },
    );
    assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
  });
} else {
  const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
    JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis };
  };
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
  for (const name of Object.getOwnPropertyNames(dom.window)) {
    if (name in globalThis) continue;
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value: Reflect.get(dom.window, name),
      writable: true,
    });
  }

  const { act, cleanup, waitFor } = await import("@testing-library/react");
  const { installTestPluginRuntime, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
  installTestPluginRuntime();
  const { createElement, useLayoutEffect } = await import("react");
  const { disposeCaptainAvailability, HIDDEN_CAPTAINS_CACHE_KEY, useCaptainRoster } =
    await import("../hooks/use-captain.ts");

  afterEach(() => {
    cleanup();
    disposeCaptainAvailability();
    localStorage.clear();
  });

  function thread(id: string, overrides: Partial<PluginSidebarThread> = {}): PluginSidebarThread {
    return {
      id,
      projectId: "proj-1",
      title: id,
      displayTitle: id,
      status: "idle",
      runtimeStatus: "idle",
      isUnread: false,
      hasPendingInteraction: false,
      queuedWork: false,
      isArchived: false,
      archivedAt: null,
      pinnedAt: null,
      sectionId: null,
      parentThreadId: null,
      parentNotifications: "auto",
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      latestAttentionAt: 1_700_000_000_000,
      activity: { workflows: 0, backgroundAgents: 0 },
      host: null,
      environment: null,
      originPluginId: null,
      ...overrides,
    } as PluginSidebarThread;
  }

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
              plugins: captainRunning ? [{ id: "captain", enabled: true, status: "running" }] : [],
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
}

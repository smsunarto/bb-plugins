// Where the list draws a thread that marked itself blocked, and how it says why.
// What makes and ends a mark is in blocked.test.ts; the shelf rules are in inbox.test.ts.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "vite-plus/test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BlockedMark } from "../lib/blocked-line.ts";
import {
  EMPTY_QUEUE,
  CAPTAIN_RUNNING_PLUGINS,
  installInboxDomShims,
  makeSidebarProjects,
  deferred,
  makeSidebarThread as thread,
} from "./helpers.ts";

const { document } = installInboxDomShims();
/** Runs what the list's one title observer does after a layout. */
let resize: (elements: readonly Element[]) => void = () => {};
globalThis.ResizeObserver = class {
  constructor(callback: ResizeObserverCallback) {
    const previous = resize;
    resize = (elements) => {
      previous(elements);
      callback(
        elements.map((target) => ({ target }) as ResizeObserverEntry),
        this,
      );
    };
  }
  observe() {}
  unobserve() {}
  disconnect() {}
};
const { act, cleanup, fireEvent, screen, waitFor, within } = await import("@testing-library/react");
const { installTestPluginRuntime, loadPluginApp, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { disposeCaptainAvailability } = await import("../hooks/use-captain.ts");
const { toast } = await import("sonner");
const app = await loadPluginApp(() => import("../app.tsx"));
const inbox = app.threadLists[0]!;

const REASON = "The security review of #412, which Ops picks up on Monday";
/** What the plugin's database holds. */
let stored: BlockedMark[] = [];
/** What the next `clearBlocked` waits for; a rejection is a write that failed. */
let clearing: Promise<void> = Promise.resolve();
/** The user's groups. */
let groups: ReturnType<typeof groupOf>[] = [];
const groupOf = (...threadIds: string[]) => ({
  id: "group",
  name: "Group",
  icon: "Layers",
  threadIds,
  createdAt: 1,
  updatedAt: 1,
});
const toastError = toast.error;
let errors: unknown[] = [];
const blockedOn = (threadId: string, reason = REASON, markedAt = 1_000): BlockedMark => ({
  threadId,
  reason,
  markedAt,
});
const rpc = {
  listLifecycle: () => ({ rows: [] }),
  listExpandedThreads: () => ({ threadIds: ["parent", "root"] }),
  listAutomationThreads: () => ({ threadIds: [] }),
  listAutoSettle: () => ({ overrides: {} }),
  listBlocked: () => ({ marks: stored }),
  clearBlocked: async ({ threadId }: { threadId: string }) => {
    await clearing;
    stored = stored.filter((mark) => mark.threadId !== threadId);
    return { marks: stored };
  },
  listGroups: () => ({ groups }),
  captains: () => ({ ids: ["cap"] }),
  hiddenCaptains: () => ({ ids: [] }),
  needsYou: () => ({}),
};

beforeEach(() => {
  stored = [];
  clearing = Promise.resolve();
  groups = [];
  errors = [];
  toast.error = (message) => errors.push(message);
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  disposeCaptainAvailability();
  toast.error = toastError;
});

async function draw(threads: readonly PluginSidebarThread[], phone = false) {
  const slot = renderSlot(
    inbox,
    {
      activeThreadId: null,
      activeProjectId: null,
      isCompactViewport: phone,
      onNavigate() {},
      experimental_scrollElement: document.body,
    },
    {
      pluginId: "gtd-sidebar",
      settings: {},
      realtimeConnectionState: "connected",
      sidebarThreads: {
        status: "ready",
        threads,
        projects: makeSidebarProjects(),
        sections: [],
        experimental_archived: {
          status: "ready",
          hasNextPage: false,
          isFetchingNextPage: false,
          isFetchNextPageError: false,
          fetchNextPage: async () => {},
        },
      },
      rpc,
      sdk: {
        subscribe: () => () => {},
        threads: { list: async () => [], queue: EMPTY_QUEUE },
        hosts: { list: async () => [] },
        plugins: { list: async () => ({ plugins: CAPTAIN_RUNNING_PLUGINS }) },
        system: { config: async () => ({ primaryHostId: "local" }) },
      },
    } as never,
  );
  await waitFor(() => assert.ok(row(threads[0]!.id) !== null, "no thread row was drawn"));
  return slot;
}

const row = (id: string) => document.querySelector(`[data-gtd-row="${id}"]`);
const link = (id: string) => row(id)!.querySelector("a")!;
/** Each section above Archived, which is always there, and its rows. */
const sections = () =>
  screen
    .getAllByRole("region")
    .map((region) => [
      region.getAttribute("aria-label") ??
        document.getElementById(region.getAttribute("aria-labelledby") ?? "")?.textContent,
      [...region.querySelectorAll("[data-gtd-row]")].map((r) => r.getAttribute("data-gtd-row")),
    ])
    .slice(0, -1);
const hasMark = (id: string) => row(id)!.querySelector('[data-icon="Blocked"]') !== null;
const openMenu = async (id: string) => {
  fireEvent.contextMenu(link(id), { clientX: 5, clientY: 5 });
  return screen.findByRole("menu");
};

describe("Not blocked", () => {
  const notBlocked = async (id: string) =>
    fireEvent.click(within(await openMenu(id)).getByRole("menuitem", { name: /Not blocked/ }));

  it("puts the thread back when the write fails", async () => {
    stored = [blockedOn("a")];
    const write = deferred();
    clearing = write.promise;
    await draw([thread("a"), thread("b")]);
    await notBlocked("a");
    await waitFor(() =>
      assert.deepEqual(
        sections().map(([name]) => name),
        ["Next Action"],
      ),
    );
    assert.ok(!hasMark("a"));
    assert.deepEqual(errors, []);
    await act(async () => write.reject(new Error("The write failed.")));
    await waitFor(() =>
      assert.deepEqual(sections(), [
        ["Blocked", ["a"]],
        ["Next Action", ["b"]],
      ]),
    );
    assert.ok(hasMark("a"));
    assert.deepEqual(errors, ["The write failed."]);
  });
});

describe("a thread's details", () => {
  const cardRow = app.threadContextCardRows.find(({ id }) => id === "blocked")!;
  const infoRow = app.threadInfoRows.find(({ id }) => id === "blocked")!;

  it("start each row with the mark, drawn by bb as the rows beside it", async () => {
    stored = [blockedOn("a")];
    for (const row of [infoRow, cardRow]) {
      const slot = renderSlot(
        row as never,
        { threadId: "a" } as never,
        { rpc, pluginId: "gtd-sidebar" } as never,
      );
      await waitFor(() => assert.ok(slot.container.textContent!.includes(REASON)));
      const icon = slot.container.querySelector("[data-icon]")!.getAttribute("data-icon");
      assert.ok(app.icons.some(({ name }) => name === icon));
    }
  });
});

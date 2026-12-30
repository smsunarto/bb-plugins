// The menu on a project's header: right-click, keyboard and the phone's sheet.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "vite-plus/test";
import { failedRead } from "@bb-plugins/testing/unanswered";
import type { ProjectFolder } from "../lib/rpc-contract.ts";
import {
  EMPTY_QUEUE,
  dispatchTouch,
  installInboxDomShims,
  makeSidebarProjects,
  makeSidebarThread as thread,
} from "./helpers.ts";

const { setCoarsePointer, document } = installInboxDomShims();
const { act, cleanup, configure, fireEvent, screen, waitFor, within } =
  await import("@testing-library/react");
const { installTestPluginRuntime, loadPluginApp, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { disposeCaptainAvailability } = await import("../hooks/use-captain.ts");
const { toast } = await import("sonner");
const app = await loadPluginApp(() => import("../app.tsx"));
const inbox = app.threadLists[0]!;

const HERE: ProjectFolder = {
  projectId: "one",
  path: "/Users/me/one",
  machine: "Laptop",
  opensIn: "finder",
};
const REMOTE: ProjectFolder = {
  projectId: "two",
  path: "/home/me/two",
  machine: "Dev PC",
  opensIn: null,
};
const held = () => new Promise<never>(() => {});

/** Null makes every copy fail. */
let copied: string[] | null;
let opened: unknown[];

interface MountOptions {
  folders?: () => unknown;
  open?: (input: unknown) => unknown;
  compact?: boolean;
  snoozed?: boolean;
}

async function mount({
  folders = () => ({ folders: [HERE, REMOTE] }),
  open = () => ({ failure: null }),
  compact = false,
  snoozed = false,
}: MountOptions = {}) {
  const threads = [
    thread("a", { projectId: "one" }),
    thread("b", { projectId: "two" }),
    thread("c", { projectId: "personal" }),
  ];
  const wake = Date.now() + 3_600_000;
  const slot = renderSlot(
    inbox,
    {
      activeThreadId: null,
      activeProjectId: null,
      isCompactViewport: compact,
      onNavigate() {},
      experimental_scrollElement: document.body,
    },
    {
      pluginId: "gtd-sidebar",
      settings: { groupThreadsByProject: true },
      sidebarThreads: {
        status: "ready",
        threads,
        projects: [
          ...makeSidebarProjects(),
          { ...makeSidebarProjects([{ id: "personal", name: "Personal" }])[0]!, isPersonal: true },
        ],
        sections: [],
        experimental_archived: null,
      },
      experimental_copyToClipboard: async ({ text }: { text: string }) => {
        copied?.push(text);
        return copied !== null;
      },
      rpc: {
        listLifecycle: () => ({
          rows: snoozed
            ? threads.map(({ id }) => ({ threadId: id, snoozedUntil: wake, snoozedAt: wake - 9 }))
            : [],
        }),
        listExpandedThreads: () => ({ threadIds: [] }),
        listAutomationThreads: () => ({ threadIds: [] }),
        listAutoSettle: () => ({ overrides: {} }),
        listBlocked: () => ({ marks: [] }),
        listGroups: () => ({ groups: [] }),
        captains: () => ({ ids: [] }),
        hiddenCaptains: () => ({ ids: [] }),
        needsYou: () => ({}),
        listProjectFolders: folders,
        openProjectFolder: (input: unknown) => {
          opened.push(input);
          return open(input);
        },
      },
      sdk: {
        subscribe: () => () => {},
        threads: { list: async () => [], queue: EMPTY_QUEUE },
        hosts: { list: async () => [] },
        plugins: { list: async () => ({ plugins: [] }) },
        system: { config: async () => ({ primaryHostId: "mac" }) },
      },
    } as never,
  );
  if (snoozed) fireEvent.click(await slot.findByRole("button", { name: /^Snoozed/ }));
  await waitFor(() => assert.ok(header("one"), "no project header was drawn"));
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
  return slot;
}

const header = (projectId: string) =>
  document.querySelector<HTMLElement>(
    `[data-project-id="${projectId}"] .gtd-project-group-header`,
  )!;
const items = () => screen.getAllByRole("menuitem").map((item) => item.textContent);
const rightClick = async (projectId: string) => {
  await act(async () => {
    fireEvent.contextMenu(header(projectId), { clientX: 5, clientY: 5 });
  });
  return screen.getByRole("menu");
};
const pick = (name: string) =>
  act(async () => {
    fireEvent.click(screen.getByRole("menuitem", { name }));
  });

/** What the toasts said, in order. */
let said: string[];
const { success, error } = toast;

beforeEach(() => {
  localStorage.clear();
  configure({ reactStrictMode: false });
  copied = [];
  opened = [];
  said = [];
  Object.assign(toast, {
    success: (message: string) => said.push(`success: ${message}`),
    error: (message: string) => said.push(`error: ${message}`),
  });
});
afterEach(() => {
  cleanup();
  disposeCaptainAvailability();
  setCoarsePointer(false);
  Object.assign(toast, { success, error });
});

describe("a project header's menu", () => {
  it("opens the folder first, then copies its path, then moves the project", async () => {
    await mount();
    await rightClick("one");
    assert.deepEqual(items(), ["Open in Finder", "Copy path", "Move down"]);
    await pick("Open in Finder");
    assert.deepEqual(opened, [{ projectId: "one" }]);
    assert.deepEqual(said, []);
    await rightClick("one");
    await pick("Copy path");
    assert.deepEqual(copied, ["/Users/me/one"]);
    assert.deepEqual(said, ["success: Path copied"]);
  });

  it("says Open folder where the machine is not a Mac", async () => {
    await mount({ folders: () => ({ folders: [{ ...HERE, opensIn: "other" }] }) });
    await rightClick("one");
    assert.equal(items()[0], "Open folder");
  });

  it("leaves opening out when the folder is only on another machine", async () => {
    await mount();
    await rightClick("two");
    assert.deepEqual(items(), ["Copy path", "Move up"]);
    await pick("Copy path");
    assert.deepEqual(copied, ["/home/me/two"]);
    assert.deepEqual(said, ["success: Path on Dev PC copied"]);
  });

  it.each([{ key: "F10", shiftKey: true }, { key: "ContextMenu" }])(
    "opens from the keyboard on a project that can't move (%o)",
    async (key) => {
      const personal = { ...HERE, projectId: "personal", path: "/Users/me" };
      await mount({ folders: () => ({ folders: [personal] }) });
      await act(async () => {
        fireEvent.keyDown(within(header("personal")).getAllByRole("button")[0]!, key);
      });
      assert.deepEqual(items(), ["Open in Finder", "Copy path"]);
      assert.equal(screen.queryAllByRole("separator").length, 0);
    },
  );

  it("still opens for a project with no folder, and says so", async () => {
    await mount();
    await rightClick("personal");
    assert.deepEqual(items(), ["No folder"]);
    assert.equal(screen.getByRole("menuitem").getAttribute("aria-disabled"), "true");
  });

  it("opens on the Snoozed shelf too", async () => {
    await mount({ snoozed: true });
    await rightClick("one");
    assert.deepEqual(items(), ["Open in Finder", "Copy path", "Move down"]);
  });

  it("shows the server's reason when the folder did not open", async () => {
    await mount({ open: () => ({ failure: "Laptop is offline." }) });
    await rightClick("one");
    await pick("Open in Finder");
    await waitFor(() => assert.deepEqual(said, ["error: Laptop is offline."]));
  });

  it("says so when the path could not be copied", async () => {
    await mount();
    copied = null;
    await rightClick("one");
    await pick("Copy path");
    assert.deepEqual(said, ["error: Couldn’t copy the path."]);
  });

  it("shimmers in the entries' place until the folders are known", async () => {
    await mount({ folders: held });
    const menu = await rightClick("one");
    assert.deepEqual(items(), ["Move down"]);
    assert.equal(menu.querySelectorAll(".animate-pulse").length, 2);
  });

  it("offers Retry when the folders can't be read, and shimmers again", async () => {
    const { read } = failedRead();
    let answer: () => unknown = read;
    await mount({ folders: () => answer() });
    const menu = await rightClick("one");
    await waitFor(() => assert.deepEqual(items(), ["Retry", "Move down"]));
    assert.ok(within(menu).getByText("Couldn’t load the folder."));
    answer = held;
    await pick("Retry");
    await waitFor(() => assert.deepEqual(items(), ["Move down"]));
    assert.ok(
      !menu.textContent!.includes("Couldn’t load"),
      "the error stayed while it reads again",
    );
    assert.equal(menu.querySelectorAll(".animate-pulse").length, 2);
  });
});

describe("on a touch screen", () => {
  const hold = async (projectId = "one") => {
    dispatchTouch(header(projectId), "touchstart", [{ clientX: 0, clientY: 0 }]);
    const sheet = await screen.findByRole("dialog", { name: /project actions$/ });
    dispatchTouch(header(projectId), "touchend");
    return sheet;
  };
  const labels = (sheet: HTMLElement) =>
    [...sheet.querySelectorAll("button, [role=menuitem]")].map((item) => item.textContent);
  /** Closes the sheet and waits for it to leave the page. */
  const close = async () => {
    fireEvent.click(document.querySelector("[data-persistent-drawer-backdrop]")!);
    await waitFor(() =>
      assert.ok(document.querySelector("[data-persistent-drawer-content]") === null),
    );
  };

  it("the phone's sheet copies the path and offers no opening", async () => {
    setCoarsePointer(true);
    await mount({ compact: true });
    const sheet = await hold();
    assert.deepEqual(labels(sheet), ["New thread in One", "Copy path", "Move down"]);
    await act(async () => {
      fireEvent.click(within(sheet).getByText("Copy path"));
    });
    assert.deepEqual(copied, ["/Users/me/one"]);
    assert.deepEqual(said, ["success: Path copied"]);
    assert.deepEqual(opened, []);
  });

  it("the sheet reads the folder again each time it opens", async () => {
    setCoarsePointer(true);
    let path = "/Users/me/old";
    await mount({ compact: true, folders: () => ({ folders: [{ ...HERE, path }] }) });
    await hold();
    await close();
    path = "/Users/me/new";
    const sheet = await hold();
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
    await act(async () => {
      fireEvent.click(within(sheet).getByText("Copy path"));
    });
    assert.deepEqual(copied, ["/Users/me/new"]);
  });

  it("a read that failed starts over when the sheet opens again", async () => {
    setCoarsePointer(true);
    let answer: () => unknown = failedRead().read;
    await mount({ compact: true, folders: () => answer() });
    const failed = await hold();
    await waitFor(() =>
      assert.deepEqual(labels(failed), ["New thread in One", "Retry", "Move down"]),
    );
    await close();
    answer = () => ({ folders: [HERE] });
    const sheet = await hold();
    await waitFor(() =>
      assert.deepEqual(labels(sheet), ["New thread in One", "Copy path", "Move down"]),
    );
    assert.ok(!sheet.textContent!.includes("Couldn’t load"));
  });

  it("a tablet's menu offers no opening either", async () => {
    setCoarsePointer(true);
    await mount();
    await rightClick("one");
    assert.deepEqual(items(), ["Copy path", "Move down"]);
  });
});

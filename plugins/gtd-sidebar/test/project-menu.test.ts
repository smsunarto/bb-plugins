// The menu on a project's header: right-click, keyboard and the phone's sheet.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "vite-plus/test";
import type { ProjectFolder } from "../lib/rpc-contract.ts";
import {
  EMPTY_QUEUE,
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
});

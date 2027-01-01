import { expect, test, vi } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";

installDom();
for (const name of ["Event", "CustomEvent", "FocusEvent", "KeyboardEvent", "PointerEvent"] as const)
  if (name in window)
    Object.defineProperty(globalThis, name, { configurable: true, value: window[name as "Event"] });
const { act, fireEvent, waitFor } = await import("@testing-library/react");
const { createElement, Fragment } = await import("react");
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { queryClient } = await import("../src/app/query.ts");
const { toast } = await import("sonner");

const thread = {
  id: "thr_1",
  projectId: "proj_1",
  environment: {
    id: "env_1",
    name: "bb-plugins",
    branchName: "scott/details",
    path: "/Users/scott/git/bb-plugins",
    isWorktree: false,
    providerId: "local",
    workspaceDisplayKind: null,
  },
  host: { id: "host_mac", name: "Scott's MacBook Pro", experimental_icon: "MachineLaptopApple" },
  experimental_workEnvironmentIds: [] as string[],
};

const HOSTS = [
  { id: "host_mac", name: "Scott's MacBook Pro" },
  { id: "host_pc", name: "Dev PC" },
  { id: "host_cloud", name: "Cloud box" },
];

type Scripts = Array<{ id: string; name: string; command: string }>;

/**
 * bb's card around the workspace rows, plus the plugin's app overlays. `rows:
 * false` models bb unmounting the rows, as its narrow-pane popover does on close.
 */
async function renderWorkspace(
  scripts: Scripts | Error = [],
  saved: (input: unknown) => Scripts = () => [],
  {
    shown = thread as object & { id: string; projectId: string },
    environments = {} as Record<string, unknown>,
    hosts = HOSTS as readonly object[],
    createTerminal = async (_args: unknown) => ({ id: "term_1" }),
    openTerminal = (): boolean => true,
    closeTerminal = async (_args: unknown) => ({}),
  } = {},
) {
  queryClient.clear();
  const app = await loadPluginApp(() => import("../src/app/app.tsx"));
  const registration = app.threadContextCardRows.find((row) => row.id === "workspace");
  const overlay = app.appOverlays.find((entry) => entry.id === "script-editor");
  if (!registration || !overlay) throw new Error("Missing workspace rows or script editor");
  const create = vi.fn(createTerminal);
  const gitRead = vi.fn(async () => {
    throw new Error("Workspace rows must not query Git");
  });
  const save = vi.fn(async (input: unknown) => ({ scripts: saved(input) }));
  // bb's harness copies the sidebar state but keeps this array, so edits reach the rows.
  const threads: object[] = [thread, shown];
  const props = {
    threadId: shown.id,
    projectId: shown.projectId,
    // bb hands rows only the environment id.
    environment: shown === thread ? { id: thread.environment.id } : null,
  };
  const Host = ({ rows = true }: { rows?: boolean }) =>
    createElement(
      Fragment,
      null,
      rows ? createElement(registration.component, props) : null,
      createElement(overlay.component as never),
    );
  const slot = renderSlot(
    { id: "host", component: Host } as never,
    {},
    {
      pluginId: "kitchen-sink",
      sidebarThreads: {
        status: "ready",
        threads: threads as never,
        projects: [{ id: "proj_1", name: "bb-plugins" }] as never,
        experimental_hosts: hosts as never,
      },
      environments: environments as never,
      openTerminal,
      sdk: {
        plugins: { callRpc: gitRead },
        terminals: { create: create as never, close: closeTerminal as never },
      },
      rpc: {
        projectScripts: () => {
          if (scripts instanceof Error) throw scripts;
          return { scripts };
        },
        saveProjectScript: save,
      } as never,
    },
  );
  const showRows = (rows: boolean) => slot.rerender(createElement(Host, { rows }));
  /** Replace bb's thread list, as a realtime update does, and re-render. */
  const setThreads = (next: readonly object[]) => {
    threads.splice(0, threads.length, ...next);
    showRows(true);
  };
  return { slot, create, gitRead, save, showRows, setThreads };
}

/**
 * Open a Radix menu the way a pointer does. jsdom has no PointerEvent to carry
 * `button`, and keyboard navigation hangs Radix menus there.
 */
function openMenu(trigger: HTMLElement) {
  act(() => {
    trigger.dispatchEvent(
      new window.MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }),
    );
  });
}

test("deleting the last script returns focus to the row and Undo restores it in place", async () => {
  const devServer = { id: "s1", name: "Dev server", command: "bun run dev" };
  const success = vi.spyOn(toast, "success");
  const { slot, save } = await renderWorkspace([devServer], (input) =>
    (input as { edit: { kind: string } }).edit.kind === "delete" ? [] : [devServer],
  );
  await slot.findByText("Run Dev server");
  openMenu(slot.getByRole("button", { name: "Project scripts" }));
  fireEvent.click(await slot.findByRole("menuitem", { name: "Edit Dev server" }));
  fireEvent.click(await slot.findByRole("button", { name: "Delete" }));
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  const addRow = await slot.findByText("Add project script");
  // The menu trigger went with the script, so focus lands on the row that replaced it.
  await waitFor(() => expect(document.activeElement).toBe(addRow.closest("button")));

  const deleted = success.mock.calls.find(([message]) => message === "Deleted Dev server");
  const undo = (deleted?.[1] as { action?: { onClick(): void } } | undefined)?.action;
  expect(undo).toBeDefined();
  act(() => undo?.onClick());
  await waitFor(() =>
    expect(save.mock.calls.at(-1)?.[0]).toEqual({
      projectId: "proj_1",
      edit: { kind: "upsert", script: devServer, index: 0 },
    }),
  );
  expect(await slot.findByText("Run Dev server")).toBeTruthy();
  success.mockRestore();
  slot.unmount();
});

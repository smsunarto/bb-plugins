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

/** A bb harness thread: it runs on the bb server in no environment and works in linked ones. */
const harnessThread = {
  ...thread,
  id: "thr_harness",
  href: "/projects/proj_1/threads/thr_harness",
  displayTitle: "Harness thread",
  environment: null,
  host: null,
  experimental_workEnvironmentIds: ["env_new", "env_old"],
};

const HOSTS = [
  { id: "host_mac", name: "Scott's MacBook Pro" },
  { id: "host_pc", name: "Dev PC" },
  { id: "host_cloud", name: "Cloud box" },
];

/** What `experimental_useEnvironment` reports for a linked checkout. */
function linked(
  id: string,
  path: string,
  host: { id: string; name: string; icon: string; connected: boolean } | null,
  unavailableLabel: string | null = null,
) {
  return {
    status: "ready",
    environment: {
      id,
      path,
      isWorktree: true,
      hostLifecycle: "active",
      unavailableLabel,
      hostId: host?.id ?? "host_pc",
      host,
    },
  };
}

const devPc = { id: "host_pc", name: "Dev PC", icon: "MachineDesktopLinux", connected: true };
const cloud = { id: "host_cloud", name: "Cloud box", icon: "MachineCloud", connected: false };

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

test("workspace rows retain machine and scripts without Git reads or actions", async () => {
  const { slot, gitRead } = await renderWorkspace();
  expect(slot.getByText("Scott's MacBook Pro")).toBeTruthy();
  await waitFor(() => expect(slot.getByText("Add project script")).toBeTruthy());
  expect(slot.queryByText("scott/details")).toBeNull();
  expect(slot.queryByText("Push & create PR")).toBeNull();
  expect(gitRead).not.toHaveBeenCalled();
  slot.unmount();
});

/** The machine row's label, tooltip and icon. */
function machineRow(slot: { container: HTMLElement }) {
  const row = slot.container.querySelector("[data-testid=bb-thread-context-card-row]");
  return {
    text: row?.textContent,
    title: row?.getAttribute("title"),
    icon: row?.getAttribute("data-icon"),
    busy: row?.querySelector("[aria-busy=true]") != null,
  };
}

test("the machine row draws bb's icon for the thread's machine", async () => {
  const { slot } = await renderWorkspace();
  expect(machineRow(slot).icon).toBe("MachineLaptopApple");
  slot.unmount();
});

test("a harness thread skips an offline newer checkout for the usable older one", async () => {
  const { slot, create } = await renderWorkspace([], undefined, {
    shown: harnessThread,
    environments: {
      env_new: linked("env_new", "/cloud/bb-plugins", cloud, "Offline"),
      env_old: linked("env_old", "/home/scott/git/bb-plugins", devPc),
    },
  });
  await waitFor(() => expect(machineRow(slot).text).toBe("Dev PC"));
  expect(machineRow(slot)).toMatchObject({
    title: "/home/scott/git/bb-plugins",
    icon: "MachineDesktopLinux",
  });
  await waitFor(() => expect(slot.getByText("Add project script")).toBeTruthy());
  openMenu(slot.getByRole("button", { name: "Checkout actions" }));
  fireEvent.click(await slot.findByText("Open terminal"));
  await waitFor(() => expect(create).toHaveBeenCalled());
  // bb refuses a thread terminal that links several environments until one is named.
  expect(create.mock.calls[0]?.[0]).toMatchObject({
    scope: { kind: "thread", threadId: "thr_harness", environmentId: "env_old" },
  });
  slot.unmount();
});

test("a harness thread with no usable checkout names a machine and offers no actions", async () => {
  const { slot } = await renderWorkspace([], undefined, {
    shown: harnessThread,
    environments: {
      env_new: linked("env_new", "/cloud/bb-plugins", cloud, "Offline"),
      env_old: linked("env_old", "/home/scott/git/bb-plugins", null, "Failed"),
    },
  });
  await waitFor(() => expect(machineRow(slot).text).toBe("Cloud box"));
  expect(slot.queryByRole("button", { name: "Checkout actions" })).toBeNull();
  expect(slot.queryByText("Add project script")).toBeNull();
  slot.unmount();
});

test("a harness thread names the checkout's machine by id when bb's machine list fails", async () => {
  // Without bb's machine list, a ready checkout reads Offline with no machine;
  // the list may never arrive, so the row must not wait for it.
  const { slot } = await renderWorkspace([], undefined, {
    shown: harnessThread,
    hosts: [],
    environments: {
      env_new: linked("env_new", "/home/scott/git/bb-plugins", null, "Offline"),
      env_old: { status: "error", environment: null },
    },
  });
  await waitFor(() => expect(machineRow(slot).text).toBe("host_pc"));
  expect(machineRow(slot).busy).toBe(false);
  expect(slot.queryByText("No machine")).toBeNull();
  slot.unmount();
});

test("a harness thread offers a usable checkout while an earlier one still loads", async () => {
  const { slot } = await renderWorkspace([], undefined, {
    shown: harnessThread,
    environments: {
      env_new: { status: "loading", environment: null },
      env_old: linked("env_old", "/home/scott/git/bb-plugins", devPc),
    },
  });
  await waitFor(() => expect(machineRow(slot).text).toBe("Dev PC"));
  expect(machineRow(slot).title).toBe("/home/scott/git/bb-plugins");
  expect(slot.getByRole("button", { name: "Checkout actions" })).toBeTruthy();
  slot.unmount();
});

test("Share thread link shows while a harness thread's checkout loads", async () => {
  const original = Object.getOwnPropertyDescriptor(navigator, "share");
  Object.defineProperty(navigator, "share", { configurable: true, value: async () => {} });
  try {
    const { slot } = await renderWorkspace([], undefined, {
      shown: harnessThread,
      environments: { env_new: { status: "loading", environment: null } },
    });
    expect(slot.getByText("Share thread link")).toBeTruthy();
    slot.unmount();
  } finally {
    if (original) Object.defineProperty(navigator, "share", original);
    else Reflect.deleteProperty(navigator, "share");
  }
});

/** A terminal request held open, as on a slow host, until the test releases it. */
function heldTerminal() {
  let release = () => {};
  const create = () =>
    new Promise<{ id: string }>((resolve) => {
      release = () => resolve({ id: "term_held" });
    });
  return { create, release: () => act(async () => release()) };
}

test("detaching a pending link keeps a launch in flight from running twice", async () => {
  const held = heldTerminal();
  const { slot, create, setThreads } = await renderWorkspace(
    [{ id: "s1", name: "Check", command: "true" }],
    undefined,
    {
      shown: harnessThread,
      environments: {
        env_new: { status: "loading", environment: null },
        env_old: linked("env_old", "/home/scott/git/bb-plugins", devPc),
      },
      createTerminal: held.create,
    },
  );
  fireEvent.click(await slot.findByText("Run Check"));
  await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  const run = () => slot.getByText("Run Check").closest("button");
  await waitFor(() => expect(run()?.disabled).toBe(true));
  // The still-pending newer link is detached; the chosen checkout is unchanged.
  act(() =>
    setThreads([thread, { ...harnessThread, experimental_workEnvironmentIds: ["env_old"] }]),
  );
  expect(machineRow(slot).title).toBe("/home/scott/git/bb-plugins");
  expect(run()?.disabled).toBe(true);
  fireEvent.click(slot.getByText("Run Check"));
  expect(create).toHaveBeenCalledTimes(1);
  await held.release();
  slot.unmount();
});

test("reattaching a once-usable checkout keeps a launch in flight from running twice", async () => {
  const held = heldTerminal();
  const preferred = linked("env_new", "/cloud/bb-plugins", devPc);
  const { slot, create, setThreads } = await renderWorkspace(
    [{ id: "s1", name: "Check", command: "true" }],
    undefined,
    {
      shown: harnessThread,
      environments: {
        env_new: preferred,
        env_old: linked("env_old", "/home/scott/git/bb-plugins", devPc),
      },
      createTerminal: held.create,
    },
  );
  await waitFor(() => expect(machineRow(slot).title).toBe("/cloud/bb-plugins"));
  // Detach the preferred checkout, then launch in the other one and hold it.
  act(() =>
    setThreads([thread, { ...harnessThread, experimental_workEnvironmentIds: ["env_old"] }]),
  );
  await waitFor(() => expect(machineRow(slot).title).toBe("/home/scott/git/bb-plugins"));
  fireEvent.click(await slot.findByText("Run Check"));
  await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  // Its machine goes offline, and it is attached again.
  preferred.environment = { ...preferred.environment, unavailableLabel: "Offline" };
  act(() => setThreads([thread, harnessThread]));
  expect(machineRow(slot).title).toBe("/home/scott/git/bb-plugins");
  const run = slot.getByText("Run Check").closest("button");
  expect(run?.disabled).toBe(true);
  fireEvent.click(slot.getByText("Run Check"));
  expect(create).toHaveBeenCalledTimes(1);
  await held.release();
  slot.unmount();
});

test("a launch in flight keeps Run off when another checkout becomes the chosen one", async () => {
  const held = heldTerminal();
  const { slot, create, setThreads } = await renderWorkspace(
    [{ id: "s1", name: "Check", command: "true" }],
    undefined,
    {
      shown: {
        ...harnessThread,
        experimental_workEnvironmentIds: ["env_old"],
      } as object as typeof thread,
      environments: {
        env_new: linked("env_new", "/cloud/bb-plugins", devPc),
        env_old: linked("env_old", "/home/scott/git/bb-plugins", devPc),
      },
      createTerminal: held.create,
    },
  );
  fireEvent.click(await slot.findByText("Run Check"));
  await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  // The preferred checkout is attached again, usable, and takes over the rows.
  act(() => setThreads([thread, harnessThread]));
  await waitFor(() => expect(machineRow(slot).title).toBe("/cloud/bb-plugins"));
  expect(slot.getByText("Run Check").closest("button")?.disabled).toBe(true);
  fireEvent.click(slot.getByText("Run Check"));
  expect(create).toHaveBeenCalledTimes(1);
  await held.release();
  slot.unmount();
});

test("a thread with many linked checkouts, all but the last still loading, offers the last", async () => {
  const ids = Array.from({ length: 64 }, (_, index) => `env_${index}`);
  const environments: Record<string, unknown> = Object.fromEntries(
    ids.map((id) => [id, { status: "loading", environment: null }]),
  );
  environments.env_63 = linked("env_63", "/home/scott/git/bb-plugins", devPc);
  const { slot } = await renderWorkspace([], undefined, {
    shown: { ...harnessThread, experimental_workEnvironmentIds: ids } as object as typeof thread,
    environments,
  });
  await waitFor(() => expect(machineRow(slot).title).toBe("/home/scott/git/bb-plugins"));
  expect(slot.getByRole("button", { name: "Checkout actions" })).toBeTruthy();
  slot.unmount();
});

test("a thread with no environment yet keeps the machine bb plans to run it on", async () => {
  const scheduled = { ...harnessThread, id: "thr_scheduled", host: thread.host };
  scheduled.experimental_workEnvironmentIds = [];
  const { slot } = await renderWorkspace([], undefined, { shown: scheduled });
  expect(machineRow(slot)).toMatchObject({
    text: "Scott's MacBook Pro",
    icon: "MachineLaptopApple",
  });
  expect(slot.queryByRole("button", { name: "Checkout actions" })).toBeNull();
  slot.unmount();
});

test("a saved script still runs in the owning thread's terminal", async () => {
  const { slot, create } = await renderWorkspace([
    { id: "s1", name: "Dev server", command: "bun run dev" },
  ]);
  fireEvent.click(await slot.findByText("Run Dev server"));
  await waitFor(() => expect(create).toHaveBeenCalled());
  expect(create.mock.calls[0]?.[0]).toMatchObject({
    scope: { kind: "thread", threadId: "thr_1" },
    start: { mode: "command", command: "bun run dev" },
  });
  // A thread with its own environment lets bb pick it.
  expect(create.mock.calls[0]?.[0]).not.toHaveProperty("scope.environmentId");
  slot.unmount();
});

test("a synchronous failure to close an unopened terminal releases the launch guard", async () => {
  const closeTerminal = vi.fn((_args: unknown): never => {
    throw new Error("unavailable");
  });
  const { slot, create } = await renderWorkspace(
    [{ id: "s1", name: "Server", command: "serve" }],
    undefined,
    { openTerminal: () => false, closeTerminal },
  );
  fireEvent.click(await slot.findByText("Run Server"));
  await waitFor(() => expect(closeTerminal).toHaveBeenCalledTimes(1));
  fireEvent.click(await slot.findByText("Run Server"));
  await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
  slot.unmount();
});

test("failed script reads offer retry without an empty-list edit action", async () => {
  queryClient.setDefaultOptions({ queries: { retry: false } });
  const { slot } = await renderWorkspace(new Error("host unavailable"));
  await waitFor(() => expect(slot.getByText("Scripts unavailable")).toBeTruthy());
  expect(slot.queryByText("Add project script")).toBeNull();
  slot.unmount();
});

test("the script editor and its draft outlive the rows that opened it", async () => {
  const { slot, showRows, save } = await renderWorkspace();
  fireEvent.click(await slot.findByText("Add project script"));
  const name = await slot.findByRole("textbox", { name: "Name" });
  fireEvent.change(name, { target: { value: "Dev server" } });
  fireEvent.change(slot.getByRole("textbox", { name: "Command" }), {
    target: { value: "bun run dev" },
  });
  // bb's popover closes on a row click, unmounting the rows; a breakpoint change remounts them.
  showRows(false);
  expect(slot.getByRole("dialog")).toBeTruthy();
  showRows(true);
  expect((slot.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe(
    "Dev server",
  );
  fireEvent.click(slot.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(save).toHaveBeenCalled());
  expect(save.mock.calls[0]?.[0]).toMatchObject({
    projectId: "proj_1",
    edit: { kind: "upsert", script: { name: "Dev server", command: "bun run dev" } },
  });
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  slot.unmount();
});

test("the last script run stays preferred when the rows remount", async () => {
  const { slot, showRows } = await renderWorkspace([
    { id: "s1", name: "Dev server", command: "bun run dev" },
    { id: "s2", name: "Storybook", command: "bun run storybook" },
  ]);
  await slot.findByText("Run Dev server");
  openMenu(slot.getByRole("button", { name: "Project scripts" }));
  fireEvent.click(await slot.findByRole("menuitem", { name: /^Storybook/ }));
  await waitFor(() => expect(slot.getByText("Run Storybook")).toBeTruthy());
  showRows(false);
  showRows(true);
  expect(await slot.findByText("Run Storybook")).toBeTruthy();
  slot.unmount();
});

test("closing the editor returns focus to the scripts menu button", async () => {
  const { slot } = await renderWorkspace([
    { id: "s1", name: "Dev server", command: "bun run dev" },
  ]);
  await slot.findByText("Run Dev server");
  const trigger = slot.getByRole("button", { name: "Project scripts" });
  openMenu(trigger);
  fireEvent.click(await slot.findByRole("menuitem", { name: "Edit Dev server" }));
  fireEvent.click(await slot.findByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  slot.unmount();
});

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

test("Esc keeps an edited script until it is pressed again", async () => {
  const { slot } = await renderWorkspace();
  fireEvent.click(await slot.findByText("Add project script"));
  const name = await slot.findByRole("textbox", { name: "Name" });
  expect(slot.getByText("Enter a name and a command to save.")).toBeTruthy();
  fireEvent.change(name, { target: { value: "Dev server" } });
  fireEvent.keyDown(name, { key: "Escape" });
  expect(slot.getByRole("dialog")).toBeTruthy();
  expect(slot.getByText("Press Esc again to discard your changes.")).toBeTruthy();
  fireEvent.keyDown(name, { key: "Escape" });
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  slot.unmount();
});

test("closed project script menus skip the other script labels until opened", async () => {
  const { slot, showRows } = await renderWorkspace([
    { id: "first", name: "First", command: "echo first" },
    { id: "second", name: "Second", command: "echo second" },
  ]);
  await slot.findByText("Run First");
  const cached = queryClient.getQueryData<{ scripts: Scripts }>([
    "projectScripts",
    { projectId: "proj_1" },
  ]);
  const other = cached?.scripts[1];
  if (!other) throw new Error("Expected the second script in the project cache");
  const name = other.name;
  const read = vi.fn(() => name);
  Object.defineProperty(other, "name", { get: read, configurable: true });
  showRows(true);
  expect(read).not.toHaveBeenCalled();
  openMenu(slot.getByRole("button", { name: "Project scripts" }));
  expect(await slot.findByRole("menuitem", { name: "Edit Second" })).toBeTruthy();
  expect(read).toHaveBeenCalled();
  slot.unmount();
});

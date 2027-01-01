import { installDom } from "@bb-plugins/testing";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { useSyncExternalStore } from "react";

installDom();
const { act, cleanup, fireEvent } = await import("@testing-library/react");
const { installTestPluginRuntime, loadPluginApp, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
const { queryClient } = await import("../src/app/query.ts");
const { clearSideChatsCache } = await import("../src/app/side-chats/side-chats-tab.tsx");

/**
 * What bb's own hooks answer, changeable while a slot is mounted. The SDK's
 * test harness fixes these at render, and always reports settings as loaded.
 */
let host: { sidebar: object; environments: Record<string, unknown>; settings: object };
const watchers = new Set<() => void>();
const setHost = (next: Partial<typeof host>) =>
  act(async () => {
    host = { ...host, ...next };
    for (const notify of watchers) notify();
  });
const useHost = () =>
  useSyncExternalStore(
    (notify) => {
      watchers.add(notify);
      return () => watchers.delete(notify);
    },
    () => host,
  );
installTestPluginRuntime();
Object.assign(
  (globalThis as unknown as { __bbPluginRuntime: { pluginSdkApp: object } }).__bbPluginRuntime
    .pluginSdkApp,
  {
    experimental_useSidebarThreads: () => useHost().sidebar,
    experimental_useEnvironment: (id: string) => useHost().environments[id] ?? READING,
    useSettings: () => useHost().settings,
  },
);

const READING = { status: "loading", environment: null };
const HOSTS = [{ id: "host_pc", name: "Dev PC" }];
const machine = { id: "host_pc", name: "Dev PC", experimental_icon: "MachineDesktopLinux" };
const thread = {
  id: "thr_1",
  projectId: "proj_1",
  href: "/projects/proj_1/threads/thr_1",
  displayTitle: "A thread",
  environment: { id: "env_1", path: "/work/repo", isWorktree: false },
  host: machine as { id: string; name: string } | null,
  experimental_workEnvironmentIds: [] as string[],
  parentThreadId: null as string | null,
  sourceThreadId: null,
  originKind: null,
  isArchived: false,
  isHidden: false,
};
/** A bb harness thread, which has no environment and works in linked ones. */
const harness = {
  ...thread,
  environment: null,
  host: null,
  experimental_workEnvironmentIds: ["env_a", "env_b"],
};
/** A linked checkout. bb calls it offline until its machine list has answered. */
const linked = (id: string, host: { id: string; name: string } | null, label?: string) => ({
  status: "ready",
  environment: {
    id,
    path: `/work/${id}`,
    isWorktree: true,
    unavailableLabel: label ?? (host ? null : "Offline"),
    hostId: "host_pc",
    host: host && { ...host, icon: "MachineDesktopLinux", connected: true },
  },
});
const LOADING = { status: "loading", threads: [], projects: [], experimental_hosts: [] };
const ready = (shown: object, hosts: object[] = HOSTS, others: object[] = []) => ({
  status: "ready",
  threads: [shown, ...others],
  projects: [{ id: "proj_1", name: "repo" }],
  experimental_hosts: hosts,
});

const SCRIPT = { id: "s1", name: "Check", command: "true" };
const forever = () => new Promise<never>(() => {});
const app = await loadPluginApp(() => import("../src/app/app.tsx"));
const byId = <Entry extends { id: string }>(entries: readonly Entry[], id: string) =>
  entries.find((entry) => entry.id === id)!;
const card = byId(app.threadContextCardRows, "workspace");
const info = (id: string) => byId(app.threadInfoRows, id);
const headerBar = byId(app.threadHeaderRows, "header-status-bar");

const props = { threadId: "thr_1", projectId: "proj_1", environment: { id: "env_1" } };
const scope = {
  kind: "thread" as const,
  threadId: "thr_1",
  projectId: "proj_1",
  environmentId: null,
};
function mount(slot: object, { rpc = {}, sdk = {} } = {}, slotProps: object = props) {
  return renderSlot(slot as never, slotProps as never, {
    pluginId: "kitchen-sink",
    composer: { scope },
    sdk: { subscribe: () => () => {}, ...sdk } as never,
    rpc: {
      projectScripts: () => ({ scripts: [SCRIPT] }),
      threadDevServers: () => ({ servers: [] }),
      ...rpc,
    } as never,
  });
}
type Slot = { container: Element };
const shimmers = ({ container }: Slot) => container.querySelectorAll(".animate-pulse").length;
/** What each card row says, with a shimmer in place of what is still loading. */
const rows = ({ container }: Slot) =>
  [...container.querySelectorAll("[data-testid=bb-thread-context-card-row]")].map((row) =>
    row.querySelector(".animate-pulse") ? "…" : row.textContent,
  );
const settled = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

const originalShare = Object.getOwnPropertyDescriptor(navigator, "share");
const allowSharing = () =>
  Object.defineProperty(navigator, "share", { configurable: true, value: async () => {} });

beforeEach(() => {
  queryClient.clear();
  queryClient.setDefaultOptions({ queries: { retry: false } });
  clearSideChatsCache();
  localStorage.clear();
  host = { sidebar: ready(thread), environments: {}, settings: { values: {}, isLoading: false } };
});
afterEach(() => {
  cleanup();
  if (originalShare) Object.defineProperty(navigator, "share", originalShare);
  else Reflect.deleteProperty(navigator, "share");
});

test("a reload holds the thread card's rows in place", async () => {
  allowSharing();
  host.sidebar = LOADING;
  const slot = mount(card);
  await settled();
  expect(rows(slot)).toEqual(["…", "…", "Share thread link"]);
  await setHost({ sidebar: ready(thread) });
  await slot.findByText("Run Check");
  expect(rows(slot)).toEqual(["Dev PC", "Run Check", "Share thread link"]);
});

test("the Info tab holds its Scripts row while the thread or its checkout loads", async () => {
  host.sidebar = LOADING;
  const slot = mount(info("project-scripts"));
  expect(shimmers(slot)).toBe(1);
  await setHost({ sidebar: ready(harness) });
  expect(shimmers(slot)).toBe(1);
  await setHost({ environments: { env_a: linked("env_a", machine) } });
  await slot.findByText("Run Check");
  expect(shimmers(slot)).toBe(0);
  await setHost({ sidebar: ready({ ...harness, experimental_workEnvironmentIds: [] }) });
  expect(slot.container.textContent).toBe("");
});

test("the header bar's place is held on a reload of a thread that had one", async () => {
  const parent = { ...thread, id: "thr_parent", displayTitle: "The parent" };
  const child = { ...thread, parentThreadId: "thr_parent" };
  const bar = ({ container }: Slot) =>
    container.querySelector("[data-kitchen-sink-header-bar]")?.className;
  host.sidebar = LOADING;
  const unknown = mount(headerBar);
  expect(bar(unknown)).toBeUndefined();
  await setHost({ sidebar: ready(child, HOSTS, [parent]) });
  await unknown.findByText("Parent: The parent");
  const loaded = bar(unknown);
  unknown.unmount();

  host.sidebar = LOADING;
  const again = mount(headerBar);
  expect(shimmers(again)).toBe(1);
  expect(bar(again)).toBe(loaded!);
  // Another thread in the same place has its own memory.
  const HeaderBar = headerBar.component;
  again.rerender(<HeaderBar {...props} threadId="thr_other" />);
  expect(bar(again)).toBeUndefined();
  again.rerender(<HeaderBar {...props} />);
  await setHost({ sidebar: ready(child, HOSTS, [parent]) });
  await again.findByText("Parent: The parent");
  expect(shimmers(again)).toBe(0);
  // Its parent is gone, so the next reload holds nothing.
  await setHost({ sidebar: ready(child) });
  expect(bar(again)).toBeUndefined();
  again.unmount();
  host.sidebar = LOADING;
  expect(bar(mount(headerBar))).toBeUndefined();
});

const { TodoBanner } = await import("../src/app/rpiv-todo/banner.tsx");
const todos = (threadId: string, rpc: object) =>
  renderSlot({ component: TodoBanner }, {}, {
    composer: { scope: { ...scope, threadId } },
    sdk: { subscribe: () => () => {} },
    rpc,
  } as never);
const task = (text: string, truncated = false) => ({
  items: [{ id: "1", text, status: "pending" }],
  truncated,
});

test("Retry and a reconnect take back a failed task refresh while the next one runs", async () => {
  let read: () => unknown = () => task("Kept");
  const slot = todos("refresh", { getRpivTodos: () => read() });
  await slot.findByText("#1 Kept");
  const fail = async () => {
    read = () => Promise.reject(new Error("Out of reach."));
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    await slot.behavior.setRealtimeConnectionState("connected");
    await slot.findByText(/Could not refresh tasks/);
    read = forever;
  };
  const said = () => slot.queryByText(/Could not refresh tasks/) !== null;
  await fail();
  fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  await settled();
  expect(said()).toBe(false);
  expect(slot.getByText("#1 Kept")).toBeDefined();
  expect(shimmers(slot)).toBe(0);
});

import { afterEach, expect, test } from "vite-plus/test";
import type { ComponentType } from "react";
import { installDom } from "@bb-plugins/testing";
import { failedRead, mountUnanswered } from "@bb-plugins/testing/unanswered";
import { CompactViewportOverrideProvider } from "@bb-plugins/ui/hooks/use-compact-viewport";
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";

installDom();
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { act, cleanup, fireEvent, waitFor } = await import("@testing-library/react");
const { queryClient } = await import("./query.ts");
const defaults = queryClient.getDefaultOptions();

afterEach(() => {
  cleanup();
  queryClient.clear();
  queryClient.setDefaultOptions(defaults);
  window.localStorage.clear();
});

const host = { id: "host_mac", name: "Local Mac" };
const connected = {
  hosts: async () => ({ selectedHostId: host.id, hosts: [{ ...host, connected: true }] }),
  overview: async () => ({
    state: "ready",
    host,
    repoPath: "/home/me/dotfiles",
    branch: "main",
    groups: [],
    gitEntries: [],
  }),
};
const held = () => new Promise<never>(() => {});
const panel = async () => (await loadPluginApp(() => import("./app.tsx"))).navPanels[0]!;

/** The page as a phone shows it: one column, with a way back to the file list. */
async function phonePage() {
  const { component } = await panel();
  const Page = component as ComponentType<PluginNavPanelProps>;
  return {
    component: (props: PluginNavPanelProps) => (
      <CompactViewportOverrideProvider isCompactViewport>
        <Page {...props} />
      </CompactViewportOverrideProvider>
    ),
  };
}

async function tasksTab() {
  const { experimental_sidebar } = await panel();
  window.localStorage.setItem("dotfiles:sidebar-section", "tasks");
  return { component: experimental_sidebar as ComponentType<PluginNavPanelProps> };
}

test("the page, its file view and its Tasks tab claim nothing before their data arrives", async () => {
  for (const [slot, subPath] of [
    [await panel(), ""],
    [await phonePage(), ".zshrc"],
    [await tasksTab(), ""],
  ] as const) {
    const mounted = await mountUnanswered(renderSlot, slot, { subPath });
    expect(mounted.container.querySelector(".animate-pulse")).not.toBeNull();
    mounted.unmount();
  }
});

test("a phone can go back, and sees the controls' place, before and after a file fails to open", async () => {
  let fail!: (cause: Error) => void;
  const slot = renderSlot(await phonePage(), { subPath: ".zshrc" } as PluginNavPanelProps, {
    rpc: {
      ...connected,
      readFile: () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    },
  });
  // The machine is still being read, then the file is: the header is the same for both.
  expect(slot.getByRole("button", { name: "Files" })).toBeTruthy();
  await waitFor(() => expect(fail).toBeDefined());
  const loading = slot.getByLabelText("Loading .zshrc");
  expect(slot.getByRole("button", { name: "Files" })).toBeTruthy();
  expect(loading.querySelectorAll(".animate-pulse").length).toBeGreaterThanOrEqual(2);

  queryClient.setDefaultOptions({ queries: { retry: false } });
  await act(async () => fail(new Error("machine asleep")));
  // The plugin's one retry of its own waits a second before it reads again.
  await slot.findByLabelText("Loading .zshrc");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    fail(new Error("machine asleep"));
  });
  await slot.findByText("machine asleep");
  expect(slot.getByRole("button", { name: "Files" })).toBeTruthy();
  expect(slot.container.querySelector(".animate-pulse")).toBeNull();
});

test("Tasks holds the machine's line while it loads, then says a failed read and retries it", async () => {
  let overview: () => Promise<unknown> = held;
  const slot = renderSlot(await tasksTab(), { subPath: "" } as PluginNavPanelProps, {
    rpc: { ...connected, overview: () => overview() },
  });
  await slot.findByLabelText("Loading the machine tasks run on");
  slot.unmount();
  queryClient.clear();

  overview = async () => {
    throw new Error("machine asleep");
  };
  const failing = renderSlot(await tasksTab(), { subPath: "" } as PluginNavPanelProps, {
    rpc: { ...connected, overview: () => overview() },
  });
  await failing.findByText(/Could not read the machine: machine asleep/, {}, { timeout: 4_000 });
  overview = connected.overview;
  fireEvent.click(failing.getByRole("button", { name: "Retry" }));
  await failing.findByText("Runs on Local Mac");
});

test("a failed machine list says so instead of shimmering on", async () => {
  const slot = renderSlot(
    { component: (await panel()).experimental_sidebar as ComponentType<PluginNavPanelProps> },
    { subPath: "" } as PluginNavPanelProps,
    {
      rpc: {
        ...connected,
        hosts: async () => {
          throw new Error("offline");
        },
      },
    },
  );
  await slot.findByRole("button", { name: "Retry machines" }, { timeout: 4_000 });
});

test("a failed reload keeps the open file and its draft, with a Retry that shows it is running", async () => {
  let read: () => Promise<unknown> = async () => ({
    content: "alias ll='ls -l'",
    sha256: "s0",
    headContent: null,
  });
  const { useFileEditor } = await import("./use-file-editor.ts");
  function Probe() {
    const editor = useFileEditor("host-a", ".zshrc" as never);
    if (editor.status !== "ready") return <output>{editor.status}</output>;
    return (
      <>
        <output>{editor.content}</output>
        <button type="button" onClick={() => editor.setContent("draft")}>
          Edit
        </button>
        <button type="button" onClick={editor.refresh}>
          Refresh
        </button>
        <p>{editor.refreshError ?? "current"}</p>
        <p>{editor.refreshing ? "reading" : "idle"}</p>
      </>
    );
  }
  const slot = renderSlot({ component: Probe }, {}, { rpc: { readFile: () => read() } });
  await slot.findByText("alias ll='ls -l'");
  fireEvent.click(slot.getByRole("button", { name: "Edit" }));

  read = async () => {
    throw new Error("machine asleep");
  };
  fireEvent.click(slot.getByRole("button", { name: "Refresh" }));
  await slot.findByText("machine asleep", {}, { timeout: 4_000 });
  expect(slot.getByText("draft")).toBeTruthy();

  read = held;
  fireEvent.click(slot.getByRole("button", { name: "Refresh" }));
  await slot.findByText("reading");
  expect(slot.getByText("draft")).toBeTruthy();
  slot.unmount();
});

test.each([
  ["the page", "overview", panel, "", "Retry"],
  ["a file", "readFile", panel, ".zshrc", "Retry"],
  ["the Tasks line", "overview", tasksTab, "", "Retry"],
  [
    "the machine list",
    "hosts",
    async () => ({
      component: (await panel()).experimental_sidebar as ComponentType<PluginNavPanelProps>,
    }),
    "",
    "Retry machines",
  ],
] as const)(
  "%s goes back to loading while its Retry runs",
  async (_name, method, view, subPath, button) => {
    const { read, retry } = failedRead();
    const slot = renderSlot(await view(), { subPath } as PluginNavPanelProps, {
      rpc: { ...connected, [method]: read },
    });
    await retry(slot.container, button);
  },
);

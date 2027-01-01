import { beforeEach, expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import type { LocalServer, McpHealth, McpServer, SignInStart } from "../contract/mcp.ts";

// The DOM must exist before the SDK's render harness is evaluated.
installDom();
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { act, cleanup, fireEvent, waitFor, within } = await import("@testing-library/react");
const { queryClient } = await import("./query.ts");

const HOST = "host_desk";
const HTTP: McpServer = {
  id: "con_docs",
  slug: "docs",
  name: "Docs",
  address: "https://docs.example.com/mcp",
  enabled: true,
  signedIn: false,
  needsMoreAccess: false,
  projectId: null,
};
const COMMAND: McpServer = {
  ...HTTP,
  id: "con_blender",
  slug: "blender",
  name: "Blender",
  address: null,
  command: "/usr/bin/uvx …",
};
const WHY = "Can't be moved: runs a local command";
const found = (name: string, more: Partial<LocalServer> = {}): LocalServer => ({
  hostId: HOST,
  key: `key_${name}`,
  name,
  agent: "claude-code",
  agentName: "Claude Code",
  path: "/home/me/.claude.json",
  address: `https://${name}.example.com/mcp`,
  serverKey: name,
  needsValues: [],
  reason: null,
  connection: null,
  ...more,
});
const local = (name: string) => found(name, { address: null, serverKey: null, reason: WHY });

const loaded = loadPluginApp(() => import("./app.tsx"));

/** The page at `subPath`, with bb's connections as a test left them. */
async function open(
  subPath: string,
  {
    servers = [HTTP],
    health = { state: "sign-in", message: null } as McpHealth,
    scan = [] as LocalServer[],
    signIn = { status: "signed-in" } as SignInStart | Error | Promise<SignInStart>,
    sidebar = false,
    next = null as Promise<McpHealth> | null,
  } = {},
) {
  /** `next` answers the next check instead of `health`. */
  const state = { servers, health, next };
  const panel = (await loaded).navPanels[0]!;
  const rpc = {
    rules: async () => ({ revision: 1, rules: [] }),
    catalog: async () => ({
      revision: 1,
      sourcePath: "/data/source",
      conflicts: [],
      unreadable: [],
      docs: [],
      skills: [],
      deleted: [],
      published: null,
    }),
    catalogShadows: async () => ({ checked: true, shadows: [] }),
    targets: async () => ({
      hosts: [{ id: HOST, name: "Desk", connected: true, kind: "desktop", os: null }],
      providers: [{ id: "claude-code", name: "Claude Code" }],
      projects: [],
    }),
    documentSources: async () => ({ projects: [] }),
    plugins: async () => ({ plugins: [] }),
    mcpServers: async () => ({ unavailable: null, servers: state.servers }),
    mcpMachines: async () => [{ id: HOST, name: "Desk", connected: true }],
    mcpHealth: async () => {
      const { next } = state;
      state.next = null;
      return next ?? state.health;
    },
    mcpSignOut: async () => {
      state.servers = [HTTP];
      state.health = { state: "sign-in", message: null };
      return null;
    },
    mcpTools: async () => ({ tools: [] }),
    mcpScan: async () => ({ hostId: HOST, found: scan, unreadable: [] }),
    mcpAdd: async () => {
      state.servers = [HTTP];
      return { connection: HTTP.id, health: state.health };
    },
    mcpSignIn: async () => {
      const begun = await signIn;
      if (begun instanceof Error) throw begun;
      if (begun.status === "signed-in") {
        state.servers = [{ ...HTTP, signedIn: true }];
        state.health = { state: "ok", message: null };
      }
      return begun;
    },
    mcpRemoveCopies: async () => {
      state.health = OUT;
      throw new Error("Sign in to bb's copy first.");
    },
    mcpMove: async () =>
      state.health.state === "sign-in" && state.servers.length > 0
        ? { outcome: "kept", connection: "con_docs", message: null, next: "sign-in" }
        : { outcome: "moved", connection: "new", message: null, next: null },
  };
  const Sidebar = panel.experimental_sidebar!;
  const both = (props: { subPath: string }) => (
    <>
      <Sidebar {...props} />
      <panel.component {...props} />
    </>
  );
  const shown = sidebar ? { ...panel, component: both } : panel;
  const slot = renderSlot(shown, { subPath }, { rpc: rpc as never });
  const Page = panel.component;
  return {
    slot,
    state,
    calls: (method: string) => slot.rpcCalls.filter((call) => call.method === method),
    asked: () => JSON.stringify(slot.navigateCalls),
    show: (next: string) => slot.rerender(<Page subPath={next} />),
  };
}
type Opened = Awaited<ReturnType<typeof open>>;

/** Both places a sign-in starts from. */
const CALLERS = {
  "the server page": async (signIn: SignInStart | Error) => {
    const page = await open("mcp/con_docs", { signIn });
    fireEvent.click(await page.slot.findByRole("button", { name: "Sign in" }));
    return page;
  },
  "Add server": async (signIn: SignInStart | Error) => {
    const page = await open("mcp/add", { servers: [], signIn });
    fireEvent.change(await page.slot.findByLabelText("Address"), {
      target: { value: "https://docs.example.com/mcp" },
    });
    fireEvent.click(page.slot.getByRole("button", { name: "Add server" }));
    return page;
  },
};

beforeEach(() => {
  cleanup();
  queryClient.clear();
  queryClient.setDefaultOptions({ queries: { retry: false } });
});

const OK: McpHealth = { state: "ok", message: null };
const OUT: McpHealth = { state: "sign-in", message: null };
const settled = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
const button = async ({ slot }: Opened, name: string) =>
  (await slot.findByRole("button", { name })) as HTMLButtonElement;

for (const [caller, start] of Object.entries(CALLERS)) {
  test(`${caller}: a sign-in that failed says why`, async () => {
    const page = await start(new Error("Docs did not answer."));
    await page.slot.findByText("Docs did not answer.");
    expect(page.slot.queryByRole("link", { name: "Open MCP settings" }) === null).toBe(true);
  });
}

test("an ok that arrives while a sign-in starts doesn't end the wait for it", async () => {
  const begun = Promise.withResolvers<SignInStart>();
  const page = await open("mcp/con_docs", { signIn: begun.promise });
  const signIn = await button(page, "Sign in");
  const before = Promise.withResolvers<McpHealth>();
  page.state.next = before.promise;
  await page.slot.emitRealtime("mcpChanged", "con_docs");
  fireEvent.click(signIn);
  before.resolve(OK);
  await settled();
  // The check asked for after the click takes its time.
  const after = Promise.withResolvers<McpHealth>();
  page.state.next = after.promise;
  begun.resolve({ status: "open", url: "https://login.example.com/" });
  await waitFor(() => expect(page.asked()).toContain("https://login.example.com/"));
  await settled();
  expect((await button(page, "Waiting…")).disabled).toBe(true);
  expect(page.slot.container.textContent).toContain("Signed out");

  page.state.servers = [{ ...HTTP, signedIn: true }];
  after.resolve(OK);
  await button(page, "Sign out");
});

test("a refused removal checks that server again", async () => {
  const page = await open("mcp/con_docs", {
    servers: [{ ...HTTP, signedIn: true }],
    health: OK,
    scan: [found("docs", { connection: "docs" })],
  });
  fireEvent.click(await button(page, "Remove that copy"));
  await page.slot.findByText("Sign in to bb's copy first.");
  await button(page, "Sign in");
  expect((await button(page, "Remove that copy")).disabled).toBe(true);
  expect(page.slot.container.textContent).toContain("Signed out");
});

test("a moved server's sign-in goes by its id, and its button follows the server", async () => {
  const page = await open("mcp/move", { servers: [], scan: [found("docs")] });
  const { slot, state, calls } = page;
  state.servers = [HTTP];
  fireEvent.click(await button(page, "Move 1 to bb"));
  fireEvent.click(await button(page, "Sign in"));
  expect((await button(page, "Signed in")).disabled).toBe(true);
  expect(calls("mcpSignIn")[0]!.input).toMatchObject({ connection: "con_docs" });
  state.health = OUT;
  await slot.emitRealtime("mcpChanged", "con_docs");
  expect((await button(page, "Sign in")).disabled).toBe(false);
});

test("a copy in bb that waits for approval says so among the duplicates", async () => {
  const { slot } = await open("duplicates", {
    health: { state: "approval", message: null },
    scan: [found("docs", { connection: "docs" })],
  });
  await slot.findByText("bb's copy needs approval");
});

test("with only local commands there is nothing to move, and Add server still leads to why", async () => {
  const scan = [local("blender"), local("aside")];
  const { slot, asked } = await open("mcp/add", { servers: [], scan });
  fireEvent.click(await slot.findByRole("button", { name: "See why" }));
  expect(asked()).toContain("mcp/move");
  slot.unmount();
  const page = await open("mcp/move", { scan });
  expect(await page.slot.findAllByText(WHY)).toHaveLength(2);
  expect(page.slot.queryAllByRole("checkbox")).toHaveLength(0);
  expect(page.slot.queryByRole("button", { name: /^Move/ }) === null).toBe(true);
});

test("the sidebar marks a server that waits for approval, in words as well", async () => {
  const { slot } = await open("mcp/con_blender", {
    servers: [COMMAND],
    health: { state: "approval", message: null },
    sidebar: true,
  });
  await slot.findByRole("img", { name: "Needs approval" });
  const list = within(slot.getByRole("navigation", { name: "Agent instructions" }));
  expect(list.getByRole("link", { name: "Blender, Needs approval" })).toBeTruthy();
});

test("Needs attention names a command that waits for approval", async () => {
  const { slot, asked } = await open("attention", {
    servers: [COMMAND],
    health: { state: "approval", message: null },
  });
  await slot.findByText("Blender runs a command that waits for your approval.");
  fireEvent.click(slot.getByRole("button", { name: "Open" }));
  expect(asked()).toContain("mcp/con_blender");
});

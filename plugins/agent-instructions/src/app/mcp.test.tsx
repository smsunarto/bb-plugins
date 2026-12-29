import { beforeEach, expect, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";
import type { LocalServer, McpHealth, McpServer, SignInStart } from "../mcp/contract.ts";
import { GATEWAY } from "../shared/gateway.ts";

// The DOM must exist before the SDK's render harness is evaluated.
installDom();
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { cleanup, fireEvent, waitFor } = await import("@testing-library/react");
const { queryClient } = await import("./query.ts");
await import("./pages/late.tsx");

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
    signIn = { status: "signed-in" } as SignInStart | Error,
    /** What the page's second check of the server answers instead, when it does. */
    late = null as Promise<McpHealth> | null,
  } = {},
) {
  const state = { servers, health };
  let reads = 0;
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
      reads++;
      return reads === 2 && late !== null ? late : state.health;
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
      if (signIn instanceof Error) throw signIn;
      if (signIn.status === "signed-in") {
        state.servers = [{ ...HTTP, signedIn: true }];
        state.health = { state: "ok", message: null };
      }
      return signIn;
    },
    mcpMove: async () => ({ outcome: "moved", connection: "new", message: null, next: null }),
  };
  const slot = renderSlot(panel, { subPath }, { rpc: rpc as never });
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
const goesToSettings = async ({ slot }: Opened) => {
  const link = await slot.findByRole("link", { name: "Open MCP settings" });
  expect(link.getAttribute("href")).toBe(`/settings/plugins/${GATEWAY}`);
};

beforeEach(() => {
  cleanup();
  queryClient.clear();
  queryClient.setDefaultOptions({ queries: { retry: false } });
});

for (const [caller, start] of Object.entries(CALLERS)) {
  test(`${caller}: a sign-in bb finished by itself shows as signed in`, async () => {
    const page = await start({ status: "signed-in" });
    if (caller === "Add server") {
      await waitFor(() => expect(page.asked()).toContain("mcp/con_docs"));
      page.show("mcp/con_docs");
    }
    await page.slot.findByRole("button", { name: "Sign out" });
    expect(page.slot.container.textContent).toContain("Signed in");
    expect(page.asked()).not.toContain("openUrl");
  });

  test(`${caller}: a sign-in that needs a choice says so and leads to bb's MCP settings`, async () => {
    const message = "Docs lists 2 authorization servers. Choose where to sign in.";
    const page = await start({ status: "settings", message });
    await page.slot.findByText(message);
    await goesToSettings(page);
  });

  test(`${caller}: a sign-in that failed says why`, async () => {
    const page = await start(new Error("Docs did not answer."));
    await page.slot.findByText("Docs did not answer.");
    expect(page.slot.queryByRole("link", { name: "Open MCP settings" }) === null).toBe(true);
  });

  test(`${caller}: a sign-in page still opens in the browser`, async () => {
    const page = await start({ status: "open", url: "https://login.example.com/" });
    await waitFor(() => expect(page.asked()).toContain("https://login.example.com/"));
  });
}

test("a check from before the sign-in can't sign the server page out again", async () => {
  const late = Promise.withResolvers<McpHealth>();
  const { slot, calls } = await open("mcp/con_docs", { late: late.promise });
  const signIn = await slot.findByRole("button", { name: "Sign in" });
  await waitFor(() => expect(calls("mcpHealth").length).toBeGreaterThan(1));
  fireEvent.click(signIn);
  await slot.findByRole("button", { name: "Sign out" });
  late.resolve({ state: "sign-in", message: null });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(slot.getByRole("button", { name: "Sign out" })).toBeTruthy();
});

test("signing out offers the sign-in again", async () => {
  const { slot } = await CALLERS["the server page"]({ status: "signed-in" });
  fireEvent.click(await slot.findByRole("button", { name: "Sign out" }));
  await slot.findByRole("button", { name: "Sign in" });
  expect(slot.queryByRole("button", { name: "Signed in" }) === null).toBe(true);
});

test("a server that was added is not added again when its sign-in did not start", async () => {
  const page = await CALLERS["Add server"]({ status: "settings", message: "Choose." });
  await page.slot.findByText("Docs is in bb, but not signed in yet.");
  expect(page.slot.queryByRole("button", { name: "Add server" }) === null).toBe(true);
  fireEvent.click(page.slot.getByRole("button", { name: "Open server" }));
  expect(page.asked()).toContain("mcp/con_docs");
  expect(page.calls("mcpAdd")).toHaveLength(1);
});

test("Move to bb counts and ticks only what it can move, and says why for the rest", async () => {
  const { slot, calls } = await open("mcp/move", {
    scan: [found("notes"), local("blender"), local("aside")],
  });
  const move = await slot.findByRole("button", { name: "Move 1 to bb" });
  expect(slot.getAllByRole("checkbox").map((box) => box.getAttribute("aria-label"))).toEqual([
    "Move notes",
  ]);
  expect(slot.getAllByText(WHY)).toHaveLength(2);
  fireEvent.click(move);
  await waitFor(() => expect(calls("mcpMove")).toHaveLength(1));
  expect(calls("mcpMove")[0]!.input).toEqual({ places: [{ hostId: HOST, key: "key_notes" }] });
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

test("a command that waits for approval shows what it runs and where to approve it", async () => {
  const message = "Blender runs a command, and bb runs it only after a person approves it.";
  const page = await open("mcp/con_blender", {
    servers: [COMMAND],
    health: { state: "approval", message },
  });
  const { slot } = page;
  await slot.findByText("/usr/bin/uvx …");
  await slot.findByText("Needs approval");
  await slot.findByText(message);
  expect(slot.container.textContent).not.toMatch(/Address|Does not answer|Sign/);
  await goesToSettings(page);
  slot.unmount();

  // Approved in bb's settings: the page asks again instead of keeping the old answer.
  const back = await open("mcp/con_blender", {
    servers: [COMMAND],
    health: { state: "ok", message: null },
  });
  await back.slot.findByText("Answers");
});

test("an approval taken back shows, whatever the last check of the command found", async () => {
  const { slot, state } = await open("mcp/con_blender", {
    servers: [COMMAND],
    health: { state: "ok", message: null },
  });
  await slot.findByText("Answers");
  // The check is still the remembered one; only bb's list of connections knows.
  state.servers = [{ ...COMMAND, needsApproval: true }];
  await slot.emitRealtime("mcpChanged", null);
  await slot.findByText("Needs approval");
  expect(slot.container.textContent).not.toContain("Answers");
  await slot.findByText("bb runs this command only after you approve it.");
  state.servers = [COMMAND];
  await slot.emitRealtime("mcpChanged", null);
  await slot.findByText("Answers");
  slot.unmount();

  // Taken back in bb's settings, which tell this plugin nothing. The page asks as it opens again.
  const back = await open("mcp/con_blender", {
    servers: [{ ...COMMAND, needsApproval: true }],
    health: { state: "ok", message: null },
  });
  await back.slot.findByText("Needs approval");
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

import { beforeEach, expect, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";
import type { LocalServer, McpHealth, McpServer, SignInStart } from "../mcp/contract.ts";
import { GATEWAY } from "../shared/gateway.ts";

// The DOM must exist before the SDK's render harness is evaluated.
installDom();
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { act, cleanup, fireEvent, waitFor, within } = await import("@testing-library/react");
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
const goesToSettings = async ({ slot }: Opened) => {
  const link = await slot.findByRole("link", { name: "Open MCP settings" });
  expect(link.getAttribute("href")).toBe(`/settings/plugins/${GATEWAY}`);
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

// Stays the first test: only then does the page arrive after the sidebar has read, as in bb.
test("a page that opens reads the list once and checks its server once, each time", async () => {
  for (const [sidebar, known] of [
    [true, false],
    [true, true],
    [false, false],
    [false, true],
  ]) {
    if (!known) queryClient.clear();
    const { slot, calls } = await open("mcp/con_docs", { sidebar });
    await slot.findByRole("button", { name: "Sign in" });
    await settled();
    expect(calls("mcpServers")).toHaveLength(1);
    expect(calls("mcpHealth").map(({ input }) => input)).toEqual([{ connection: "con_docs" }]);
    slot.unmount();
  }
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

test("a change to one server checks that one, and a change to the list checks none", async () => {
  const wiki = { ...HTTP, id: "con_wiki", slug: "wiki", name: "Wiki" };
  const { slot, calls } = await open("attention", { servers: [HTTP, wiki] });
  await slot.findByText("Wiki needs you to sign in again.");
  const checked = () =>
    calls("mcpHealth").map(({ input }) => (input as { connection: string }).connection);
  expect(checked()).toEqual(["con_docs", "con_wiki"]);
  await slot.emitRealtime("mcpChanged", "con_docs");
  await settled();
  expect(checked()).toEqual(["con_docs", "con_wiki", "con_docs"]);
  await slot.emitRealtime("mcpChanged", null);
  await settled();
  expect(checked()).toHaveLength(3);
});

test("only an answer asked for after the click ends the wait for a sign-in", async () => {
  const page = await open("mcp/con_docs", {
    signIn: { status: "open", url: "https://login.example.com/" },
  });
  const { slot, state } = page;
  const signIn = await button(page, "Sign in");
  // A check from before the click is still on its way.
  const before = Promise.withResolvers<McpHealth>();
  state.next = before.promise;
  await slot.emitRealtime("mcpChanged", "con_docs");
  fireEvent.click(signIn);
  expect((await button(page, "Waiting…")).disabled).toBe(true);
  before.resolve(OK);
  await settled();
  expect((await button(page, "Waiting…")).disabled).toBe(true);
  expect(slot.container.textContent).toContain("Signed out");

  state.health = OK;
  state.servers = [{ ...HTTP, signedIn: true }];
  await slot.emitRealtime("mcpChanged", "con_docs");
  // The second sign-in on the same page waits as the first did.
  fireEvent.click(await button(page, "Sign out"));
  fireEvent.click(await button(page, "Sign in"));
  await button(page, "Waiting…");
  await settled();
  await button(page, "Waiting…");
  expect(slot.container.textContent).toContain("Signed out");
});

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

test("a check from before a sign-in bb finished by itself can't undo it", async () => {
  const page = await open("mcp/con_docs");
  const signIn = await button(page, "Sign in");
  const before = Promise.withResolvers<McpHealth>();
  page.state.next = before.promise;
  await page.slot.emitRealtime("mcpChanged", "con_docs");
  fireEvent.click(signIn);
  await button(page, "Sign out");
  before.resolve(OUT);
  await settled();
  await button(page, "Sign out");
});

test("a first check still on its way can't answer for a sign-in or a change after it", async () => {
  const page = await open("mcp/move", { servers: [], scan: [found("docs")] });
  const first = Promise.withResolvers<McpHealth>();
  page.state.servers = [HTTP];
  page.state.next = first.promise;
  fireEvent.click(await button(page, "Move 1 to bb"));
  fireEvent.click(await button(page, "Sign in"));
  expect((await button(page, "Signed in")).disabled).toBe(true);
  first.resolve(OUT);
  await settled();
  await button(page, "Signed in");
  cleanup();
  queryClient.clear();

  // Another window hears of the change while its own first check is on its way.
  const old = Promise.withResolvers<McpHealth>();
  const again = await open("mcp/con_docs", {
    servers: [{ ...HTTP, signedIn: true }],
    health: OK,
    next: old.promise,
  });
  await waitFor(() => expect(again.calls("mcpHealth")).toHaveLength(1));
  await again.slot.emitRealtime("mcpChanged", "con_docs");
  await button(again, "Sign out");
  old.resolve(OUT);
  await settled();
  await button(again, "Sign out");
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

test("a server signed out elsewhere offers the sign-in again", async () => {
  const page = await CALLERS["the server page"]({ status: "signed-in" });
  await button(page, "Sign out");
  page.state.servers = [HTTP];
  page.state.health = OUT;
  await page.slot.emitRealtime("mcpChanged", "con_docs");
  expect((await button(page, "Sign in")).disabled).toBe(false);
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

test("an approval given or taken back in bb's settings shows as the page opens again", async () => {
  for (const [health, text] of [
    [OK, "Answers"],
    [{ state: "approval", message: null }, "Needs approval"],
    [OK, "Answers"],
  ] as const) {
    const { slot } = await open("mcp/con_blender", { servers: [COMMAND], health });
    await slot.findByText(text);
    slot.unmount();
  }
});

test("one server that can't be moved is spoken of as one", async () => {
  const { slot } = await open("mcp/add", { servers: [], scan: [local("blender")] });
  await slot.findByText("Move to bb can't move the server in your agents' own settings.");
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

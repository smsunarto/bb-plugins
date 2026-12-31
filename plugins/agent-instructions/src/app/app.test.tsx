import { beforeEach, expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import { failedRead, mountUnanswered } from "@bb-plugins/testing/unanswered";
import { experimental_PluginRpcRefusal } from "@get-bb/plugin-sdk";
import { CompactViewportOverrideProvider } from "@bb-plugins/ui/hooks/use-compact-viewport";
import type { ComponentProps } from "react";
import type { CatalogListing } from "../catalog/contract.ts";
import type { LocalServer, McpServer } from "../mcp/contract.ts";
import type { Preview } from "../preview/preview.ts";
import { readOnlyRefusal } from "../shared/block.ts";
import type { Rule, RulesState } from "../shared/rules.ts";
import type { Targets } from "../shared/targets.ts";

// The DOM must exist before the SDK's render harness is evaluated.
installDom();
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { act, cleanup, fireEvent, waitFor, within } = await import("@testing-library/react");
const { queryClient } = await import("./query.ts");
const { issuesOf } = await import("./attention.ts");
const { resetDraftsForTest } = await import("./drafts.ts");
const { setSourceMode } = await import("./text.tsx");
const { GoProvider, RouteLink } = await import("./page.tsx");
const { setChoice } = await import("./pages/preview.tsx");
// The parts the app loads on first use. A busy machine can take longer than a test waits for them.
await Promise.all([import("./prompt-editor.tsx"), import("./diff-card.tsx")]);

const HOST = "host_desk";
const SHA = "a".repeat(64);
const targets: Targets = {
  hosts: [{ id: HOST, name: "Desk", connected: true, kind: "desktop", os: null }],
  providers: [
    { id: "claude-code", name: "Claude Code" },
    { id: "codex", name: "Codex" },
  ],
  projects: [{ id: "proj_shop", name: "shop" }],
};
const rule = (id: string, name: string, more: Partial<Rule> = {}): Rule => ({
  id,
  name,
  enabled: true,
  instructions: `${name} text.`,
  when: { hosts: [], providers: [], models: [], projects: [] },
  ...more,
});
const server = (id: string, name: string): McpServer => ({
  id,
  slug: name.toLowerCase(),
  name,
  address: `https://${name.toLowerCase()}.example.com/mcp`,
  enabled: true,
  signedIn: false,
  needsMoreAccess: false,
  projectId: null,
});
const local = (name: string, more: Partial<LocalServer> = {}): LocalServer => ({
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

/** What bb holds. A test changes it, then tells the page as the server would. */
function world() {
  return {
    rules: { revision: 1, rules: [rule("release", "Release checks"), rule("voice", "Voice")] },
    catalog: {
      revision: 1,
      sourcePath: "/data/source",
      conflicts: [],
      unreadable: [],
      docs: [{ id: "shared", name: "shared", enabled: true, characters: 12, sha256: SHA }],
      skills: [
        {
          name: "changelog",
          description: "Write the changelog.",
          enabled: true,
          treeSha: SHA,
          files: ["SKILL.md", "references/tone.md"].map((path) => ({
            path,
            executable: false,
            size: 10,
            text: true,
          })),
        },
      ],
      deleted: [],
      published: null,
    } as CatalogListing,
    servers: [] as McpServer[],
    health: {} as Record<string, "ok" | "sign-in" | "unreachable">,
    found: [] as LocalServer[],
    preview: { sections: [], notRead: [] } as Preview,
  };
}
type World = ReturnType<typeof world>;

const loaded = loadPluginApp(() => import("./app.tsx"));

function handlers(state: World) {
  const current = (): RulesState => state.rules;
  return {
    rules: async () => current(),
    catalog: async () => state.catalog,
    catalogShadows: async () => ({ checked: true, shadows: [] }),
    targets: async () => targets,
    models: async ({ provider }: { provider: string }) => ({
      models:
        provider === "claude-code"
          ? [
              { id: "claude-opus-5-6", name: "Opus 5.6" },
              { id: "claude-opus-5-5", name: "Opus 5.5" },
            ]
          : [],
    }),
    documentSources: async () => ({ projects: [] }),
    plugins: async () => ({
      plugins: [
        {
          id: "mentions",
          name: "Mentions",
          status: "running",
          readOnly: null,
          tools: [],
          files: [{ path: "instructions/note.md", kind: "prompt", tool: null, chars: 20 }],
        },
      ],
    }),
    file: async () => ({
      content: "Look at {{name}}.\n",
      placeholders: ["name"],
      maxChars: null,
    }),
    preview: async () => state.preview,
    duplicateLines: async () => ({ lines: [] }),
    mcpServers: async () => ({ unavailable: null, servers: state.servers }),
    mcpMachines: async () => [{ id: HOST, name: "Desk", connected: true }],
    mcpHealth: async ({ connection }: { connection: string }) => ({
      state: state.health[connection] ?? "ok",
      message: null,
    }),
    mcpTools: async () => ({ tools: [] }),
    mcpScan: async () => ({ hostId: HOST, found: state.found, unreadable: [] }),
    mcpRemoveCopies: async () => {
      state.found = [];
      return { removed: 1, failed: [] };
    },
    mcpMove: async () => ({ outcome: "moved", connection: "new", message: null, next: null }),
    changeRule: async (change: { op: string; previous: Rule | null; rule?: Rule }) => {
      const stored = state.rules.rules.find(({ id }) => id === change.previous?.id);
      if (JSON.stringify(stored) !== JSON.stringify(change.previous ?? undefined))
        return { ...current(), outcome: "conflict" };
      const others = state.rules.rules.filter(({ id }) => id !== change.previous?.id);
      state.rules = {
        revision: state.rules.revision + 1,
        rules: change.rule === undefined ? others : [change.rule, ...others],
      };
      return { ...current(), outcome: "saved" };
    },
  };
}

async function open(
  subPath: string,
  state: World = world(),
  overrides: Record<string, unknown> = {},
) {
  const panel = (await loaded).navPanels[0]!;
  const rpc = { ...handlers(state), ...overrides };
  const slot = renderSlot(panel, { subPath }, { rpc: rpc as never });
  const Page = panel.component;
  return {
    slot,
    state,
    calls: (method: string) =>
      slot.rpcCalls.filter((call) => call.method === method).map((call) => call.input as never),
    /** Where the plugin last asked bb to go. */
    asked: () => JSON.stringify(slot.navigateCalls.at(-1) ?? null),
    show: (next: string) => slot.rerender(<Page subPath={next} />),
  };
}
const type = (box: HTMLElement, value: string) => fireEvent.change(box, { target: { value } });
const editor = (slot: { findByRole: (role: string, by: object) => Promise<HTMLElement> }) =>
  slot.findByRole("textbox", { name: "What it says" });

beforeEach(() => {
  cleanup();
  queryClient.clear();
  queryClient.setDefaultOptions({ queries: { retry: 1 } });
  resetDraftsForTest();
  setSourceMode(true);
});

test("an edit waits for Save, which sends only that rule", async () => {
  const { slot, calls } = await open("rules/release");
  const box = await editor(slot);
  expect(slot.queryByRole("button", { name: "Save" })).toBeNull();
  type(box, "Tag it twice.");
  expect(calls("changeRule")).toEqual([]);
  fireEvent.click(slot.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(slot.queryByRole("button", { name: "Save" })).toBeNull());
  expect(calls("changeRule")).toEqual([
    {
      op: "save",
      previous: rule("release", "Release checks"),
      rule: rule("release", "Release checks", { instructions: "Tag it twice." }),
    } as never,
  ]);
  expect((await editor(slot)) as HTMLTextAreaElement).toHaveProperty("value", "Tag it twice.");
});

test("typing back to the saved text leaves nothing unsaved", async () => {
  const { slot } = await open("rules/release");
  const box = await editor(slot);
  type(box, "Other.");
  expect(slot.getByRole("button", { name: "Save" })).toBeTruthy();
  type(box, "Release checks text.");
  expect(slot.queryByRole("button", { name: "Save" })).toBeNull();
});

test("moving to another page of the plugin asks, and keeps the text unless it is discarded", async () => {
  const { slot, show, asked } = await open("rules/release");
  type(await editor(slot), "Unsaved.");
  // The browser's Back changes the page without asking first.
  show("rules");
  const dialog = await slot.findByRole("alertdialog", { name: "Discard changes?" });
  expect(dialog.textContent).toContain("Your unsaved changes to Release checks will be lost.");
  fireEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
  expect(asked()).toContain("rules/release");
  show("rules/release");
  expect((await editor(slot)) as HTMLTextAreaElement).toHaveProperty("value", "Unsaved.");
  show("rules");
  fireEvent.click(await slot.findByRole("button", { name: "Discard" }));
  show("rules/release");
  expect((await editor(slot)) as HTMLTextAreaElement).toHaveProperty(
    "value",
    "Release checks text.",
  );
});

test("leaving the plugin with unsaved text brings the page back with the question", async () => {
  const first = await open("rules/release");
  type(await editor(first.slot), "Unsaved.");
  first.slot.unmount();
  await waitFor(() => expect(first.asked()).toContain("rules/release"));
  const { slot } = await open("rules/release", first.state);
  expect(await slot.findByRole("alertdialog", { name: "Discard changes?" })).toBeTruthy();
});

test("leaving without unsaved text goes through", async () => {
  const first = await open("rules/release");
  await editor(first.slot);
  first.slot.unmount();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(first.slot.navigateCalls).toEqual([]);
});

test("a change made elsewhere is never overwritten without asking", async () => {
  const { slot, state, calls } = await open("rules/release");
  type(await editor(slot), "Mine.");
  const theirs = rule("release", "Release checks", { instructions: "Theirs." });
  state.rules = { revision: 2, rules: [theirs, state.rules.rules[1]!] };
  await slot.emitRealtime("sourceChanged", { revision: 1, rulesRevision: 2 });
  await slot.findByText(/changed .*after you started editing/);
  fireEvent.click(slot.getByRole("button", { name: "Overwrite with mine" }));
  await waitFor(() => expect(calls("changeRule")).toHaveLength(1));
  expect(calls("changeRule")[0]).toMatchObject({
    previous: theirs,
    rule: { instructions: "Mine." },
  });
});

test("a refused save keeps the text and says why", async () => {
  const { slot } = await open("rules/release", world(), {
    changeRule: async () => {
      throw new experimental_PluginRpcRefusal(readOnlyRefusal("Backup folder found."));
    },
  });
  type(await editor(slot), "Mine.");
  fireEvent.click(slot.getByRole("button", { name: "Save" }));
  await slot.findByText(/could not be saved|not saved|can't be saved/i);
  expect((await editor(slot)) as HTMLTextAreaElement).toHaveProperty("value", "Mine.");
  expect(slot.getByRole("button", { name: "Save" })).toBeTruthy();
});

test("a model is picked by family or by version, never as a pattern", async () => {
  const { slot, calls } = await open("rules/release");
  await editor(slot);
  const models = slot.getByRole("combobox", { name: "Models" });
  fireEvent.focus(models);
  await waitFor(() => {
    type(models, "op");
    expect(slot.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "OpusEvery version",
      "Opus 5.6",
      "Opus 5.5",
    ]);
  });
  fireEvent.keyDown(models, { key: "Enter" });
  fireEvent.click(slot.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(calls("changeRule")).toHaveLength(1));
  expect(calls("changeRule")[0]).toMatchObject({ rule: { when: { models: ["opus"] } } });
  type(models, "claude-*");
  expect(slot.queryAllByRole("option")).toEqual([]);
});

test("the sidebar counts what needs attention and marks what is set up twice", async () => {
  const state = world();
  state.servers = [server("con_docs", "Docs"), server("con_wiki", "Wiki")];
  state.health = { con_wiki: "sign-in" };
  state.found = [local("docs", { connection: "docs" }), local("notes"), local("maps")];
  state.catalog.unreadable = [{ path: "rules/old.md", error: "name a model, not a pattern" }];
  const panel = (await loaded).navPanels[0]!;
  const slot = renderSlot(
    { ...panel, component: panel.experimental_sidebar! },
    { subPath: "" },
    { rpc: handlers(state) as never },
  );
  await slot.findByRole("img", { name: "Signed out" });
  await slot.findByRole("img", { name: "Also in an agent's own settings" });
  expect((await slot.findByRole("link", { name: "Move 2 to bb" })).getAttribute("href")).toContain(
    "mcp/move",
  );
  const attention = slot.getByRole("link", { name: /^Needs attention/ });
  expect(attention.closest("li, div")?.parentElement?.textContent).toContain("2");
});

test("a rule file nothing can read is named, with the reason", async () => {
  const state = world();
  state.catalog.unreadable = [{ path: "rules/old.md", error: "name a model, not a pattern" }];
  const { slot } = await open("attention", state);
  await slot.findByText("rules/old.md can't be read, so no agent follows it.");
  fireEvent.click(slot.getByRole("button", { name: "Details" }));
  await slot.findByText("name a model, not a pattern");
});

test("a spare MCP copy can go only while bb's own answers", async () => {
  const state = world();
  state.servers = [server("con_docs", "Docs"), server("con_wiki", "Wiki")];
  state.health = { con_wiki: "sign-in" };
  state.found = [local("docs", { connection: "docs" }), local("wiki", { connection: "wiki" })];
  const { slot, calls } = await open("duplicates", state);
  const remove = await slot.findByRole("button", { name: "Remove the copy of Docs" });
  await waitFor(() => expect(remove).toHaveProperty("disabled", false));
  expect(slot.queryByRole("button", { name: "Remove the copy of Wiki" })).toBeNull();
  expect(slot.getByRole("button", { name: "Sign in" })).toBeTruthy();
  fireEvent.click(remove);
  await waitFor(() => expect(calls("mcpRemoveCopies")).toHaveLength(1));
  expect(calls("mcpRemoveCopies")).toEqual([
    { connection: "con_docs", places: [{ hostId: HOST, key: "key_docs" }] } as never,
  ]);
});

test("moving a server asks for a value bb must be given, and sends it nowhere else", async () => {
  const state = world();
  state.found = [local("metrics", { needsValues: ["Authorization"] })];
  const { slot, calls } = await open("mcp/move", state);
  fireEvent.click(await slot.findByRole("button", { name: "Move 1 to bb" }));
  const field = await slot.findByLabelText("Authorization");
  expect(field).toHaveProperty("type", "password");
  expect(calls("mcpMove")).toEqual([]);
  type(field, "Bearer made-up");
  fireEvent.click(slot.getByRole("button", { name: "Move to bb" }));
  await waitFor(() => expect(calls("mcpMove")).toHaveLength(1));
  expect(calls("mcpMove")).toEqual([
    {
      places: [{ hostId: HOST, key: "key_metrics" }],
      values: { Authorization: "Bearer made-up" },
    } as never,
  ]);
  const others = slot.rpcCalls.filter(({ method }) => method !== "mcpMove");
  expect(JSON.stringify(others)).not.toContain("made-up");
});

test("Preview shows each part in order and what is left out", async () => {
  const state = world();
  state.preview = {
    sections: [
      {
        id: "rules",
        title: "Rules",
        raw: "Release checks text.",
        items: [
          {
            id: "release",
            name: "Release checks",
            text: "Release checks text.",
            subPath: "rules/release",
            when: null,
          },
        ],
        note: null,
      },
    ],
    notRead: [{ id: "voice", name: "Voice", subPath: "rules/voice", why: "provider", when: null }],
  };
  const { slot, calls } = await open("preview", state);
  await slot.findByRole("heading", { name: "Release checks" });
  expect(slot.getByText("Not read")).toBeTruthy();
  expect(slot.getAllByText("Voice").length).toBeGreaterThan(0);
  expect(slot.getByRole("link", { name: "Open Release checks" }).getAttribute("href")).toContain(
    "rules/release",
  );
  expect(calls("preview")[0]).toMatchObject({ provider: "claude-code", hostId: HOST });
});

test("a form opens on its first field, and again after it was closed", async () => {
  const { slot } = await open("skills");
  const add = () => slot.getAllByRole("button", { name: "New" }).at(-1)!;
  await waitFor(() => add());
  for (const _ of ["first", "again"]) {
    // As in Safari, the click itself moves no focus.
    fireEvent.click(add());
    const name = await slot.findByRole("textbox", { name: "Name" });
    expect(document.activeElement === name).toBe(true);
    fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(slot.queryByRole("dialog") === null).toBe(true));
    await waitFor(() => expect(document.activeElement === add()).toBe(true));
  }
});

test("a form opened from a page's menu hands the focus back to the menu's button", async () => {
  const component = (await loaded).navPanels[0]!.headerContent!;
  const slot = renderSlot(
    { component },
    { subPath: "skills/changelog/SKILL.md" },
    { rpc: handlers(world()) as never },
  );
  const menu = await slot.findByRole("button", { name: "More" });
  for (const _ of ["first", "again"]) {
    menu.focus();
    fireEvent.keyDown(menu, { key: "Enter" });
    fireEvent.click(await slot.findByRole("menuitem", { name: "New file" }));
    await slot.findByRole("textbox");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(slot.queryByRole("dialog") === null).toBe(true));
    await waitFor(() => expect(document.activeElement === menu).toBe(true));
  }
});

/** A press as a browser makes it: it moves the focus, unless the control keeps it from doing so. */
function press(target: HTMLElement) {
  fireEvent.pointerDown(target, { button: 0, pointerType: "mouse" });
  if (fireEvent.mouseDown(target, { button: 0 }))
    act(() => {
      if (target.tabIndex >= 0 || target.hasAttribute("tabindex")) target.focus();
      else (document.activeElement as HTMLElement | null)?.blur();
    });
  fireEvent.pointerUp(target, { button: 0, pointerType: "mouse" });
  fireEvent.mouseUp(target, { button: 0 });
  fireEvent.click(target);
}

for (const [menuName, item, subPath, compact] of [
  ["More", "New file", "skills/changelog/SKILL.md", false],
  ["More", "New global file", "docs/shared", false],
  ["More", "Rename", "docs/shared", false],
  ["More", "New file", "skills/changelog/SKILL.md", true],
  ["New", "New skill", "", true],
] as const) {
  const openForm = async () => {
    const Header = (await loaded).navPanels[0]!.headerContent!;
    const component = (props: ComponentProps<typeof Header>) => (
      <CompactViewportOverrideProvider isCompactViewport={compact}>
        <Header {...props} />
      </CompactViewportOverrideProvider>
    );
    const state = world();
    state.catalog.docs.push({ ...state.catalog.docs[0]!, id: "other", name: "other" });
    const slot = renderSlot({ component }, { subPath }, { rpc: handlers(state) as never });
    const menu = await slot.findByRole("button", { name: menuName });
    return {
      slot,
      menu,
      pick: async () => {
        press(menu);
        press(await slot.findByRole("menuitem", { name: item }));
      },
    };
  };
  const where = `${item}${compact ? " on a phone" : ""}`;

  test(`${where}: closing the form hands the focus back on first and later opens`, async () => {
    const { slot, menu, pick } = await openForm();
    for (const _ of ["first", "again"]) {
      await pick();
      await slot.findAllByRole("textbox");
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      await waitFor(() => expect(slot.queryAllByRole("textbox").length === 0).toBe(true));
      await waitFor(() => expect(document.activeElement === menu).toBe(true));
    }
  });
}

test("deleting one skill file or rule never waits on the other pages", async () => {
  const { slot } = await open("rules");
  await slot.findByText("Release checks");
  await act(async () => {
    fireEvent.click(slot.getByRole("checkbox", { name: /Release checks/ }));
  });
  expect(slot.getByText("1 rule selected")).toBeTruthy();
  fireEvent.click(slot.getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(slot.queryByText("Release checks")).toBeNull());
  expect(slot.getByText("Voice")).toBeTruthy();
});

test("a plugin prompt can't be saved without the placeholders its code fills", async () => {
  const { slot, calls } = await open("plugins/mentions/file/instructions/note.md");
  type(await slot.findByRole("textbox", { name: "note.md" }), "Look.");
  expect(slot.getByText(/^Missing/).textContent).toContain("Missing {{name}},");
  expect(slot.getByRole("button", { name: "Save" })).toHaveProperty("disabled", true);
  fireEvent.keyDown(slot.getByRole("textbox", { name: "note.md" }), { key: "s", ctrlKey: true });
  fireEvent.click(slot.getByRole("button", { name: "Put it back" }));
  expect(slot.getByRole("button", { name: "Save" })).toHaveProperty("disabled", false);
  expect(calls("save")).toEqual([]);
});

const forever = () => new Promise<never>(() => {});
const refuse = () => Promise.reject(new Error("Out of reach."));
const shimmers = (slot: { container: Element }) =>
  slot.container.querySelectorAll(".animate-pulse").length;
const absent = (found: Element | null) => expect(found === null).toBe(true);
const settled = () => act(() => new Promise((resolve) => setTimeout(resolve, 30)));
/** Reads fail at once here, instead of after the app's one retry. */
const failFast = () => queryClient.setDefaultOptions({ queries: { retry: false } });
/** A read left in the cache by an earlier visit, long enough ago to be read again. */
const visited = (key: readonly unknown[], data: unknown, age = 600_000) =>
  queryClient.setQueryData(key, data, { updatedAt: Date.now() - age });

const SHOP = {
  id: "src_desk",
  hostId: HOST,
  rootPath: "/home/me/git/shop",
  hostName: "Desk",
  connected: true,
  isDefault: true,
};
const projects = { projects: [{ id: "proj_shop", name: "shop", sources: [SHOP] }] };
const files = {
  files: ["AGENTS.md"],
  missing: [] as string[],
  warnings: [] as string[],
  truncated: false,
};
const project = {
  documentSources: async () => projects,
  documentFiles: async () => files,
  mergeState: async () => ({ lines: 0, thread: null }),
};

const PAGES = [
  "preview",
  "docs/shared",
  "rules",
  "rules/release",
  "skills",
  "skills/changelog/SKILL.md",
  "projects/proj_shop",
  "projects/proj_shop/src_desk/AGENTS.md",
  `projects/at/${HOST}/${encodeURIComponent(SHOP.rootPath)}`,
  "plugins/mentions/file/instructions/note.md",
  "plugins/mentions/tool/mention",
  "duplicates",
  "deleted",
  "attention",
  "mcp/move",
  "mcp/con_docs",
];

test("no page claims anything before its data arrives", async () => {
  const panel = (await loaded).navPanels[0]!;
  for (const subPath of PAGES) {
    queryClient.clear();
    const slot = await mountUnanswered(renderSlot, panel, { subPath });
    if (shimmers(slot) === 0) throw new Error(`${subPath} draws nothing while it loads.`);
    slot.unmount();
  }
});

test("the sidebar and the title claim nothing before their data arrives", async () => {
  const panel = (await loaded).navPanels[0]!;
  const part = (component: unknown, subPath: string) => {
    queryClient.clear();
    return mountUnanswered(renderSlot, { ...panel, component } as object, { subPath });
  };
  expect(shimmers(await part(panel.experimental_sidebar, "attention"))).toBeGreaterThan(3);
  for (const [subPath, known] of [
    ["rules/release", "Rules"],
    ["projects/proj_shop", "Projects"],
    ["plugins/mentions/file/instructions/note.md", "Plugins"],
    ["mcp/con_docs", "MCP"],
    ["docs/shared", ""],
  ] as const) {
    const title = await part(panel.experimental_headerTitle, subPath);
    expect(shimmers(title)).toBe(1);
    expect(title.container.textContent).toContain(known);
    expect(title.container.textContent).not.toMatch(
      /Untitled|Project(?!s)|mentions|MCP server|Global|proj_shop/,
    );
    title.unmount();
  }
});

test("the window's title ends at what is known, and a rule without a name says so once read", async () => {
  const panel = (await loaded).navPanels[0]!;
  let renders = 0;
  const { experimental_usePageTitle: usePageTitle } = panel as never as {
    experimental_usePageTitle: (props: object) => { title: string };
  };
  const Named = ({ subPath }: { subPath: string }) => {
    renders++;
    return <p>{usePageTitle({ subPath }).title}</p>;
  };
  const slot = renderSlot({ ...panel, component: Named } as never, { subPath: "rules/x" }, {});
  expect(slot.container.textContent).toBe("Rules");
  act(() => void queryClient.setQueryData(["rules"], { revision: 1, rules: [rule("x", "")] }));
  await waitFor(() => expect(slot.container.textContent).toBe("Untitled rule"));
  const before = renders;
  act(() => void queryClient.setQueryData(["plugins"], { plugins: [{ id: "a", name: "A" }] }));
  expect(renders).toBe(before);
  slot.rerender(<Named subPath="plugins/a/file/instructions/note.md" />);
  expect(slot.container.textContent).toBe("note.md");
  slot.rerender(<Named subPath="rules/x" />);
  act(
    () => void queryClient.setQueryData(["rules"], { revision: 2, rules: [rule("x", "Edited")] }),
  );
  await waitFor(() => expect(slot.container.textContent).toBe("Edited"));
  expect(slot.rpcCalls).toEqual([]);
});

test("an item missing from a list read earlier is looked for again before it is called gone", async () => {
  failFast();
  const old = world();
  const seed = (age?: number) => {
    visited(["rules"], { revision: 1, rules: [] }, age);
    visited(["catalog"], { ...old.catalog, docs: [], skills: [] }, age);
    visited(["documentSources"], { projects: [] }, age);
    visited(["plugins"], { plugins: [] }, age);
    visited(["mcpServers"], { unavailable: null, servers: [] }, age);
  };
  const lists = ["rules", "catalog", "documentSources", "plugins", "mcpServers"];
  const every = (read: unknown) => Object.fromEntries(lists.map((method) => [method, read]));
  const GONE = /deleted|no longer|not installed|No project in bb/;
  for (const subPath of PAGES.filter((page) => /\/./.test(page) && page !== "mcp/move")) {
    // Even one read a moment ago can miss what an agent just made.
    for (const age of [600_000, 0]) {
      queryClient.clear();
      seed(age);
      const waiting = await open(subPath, old, { catalogFile: forever, ...every(forever) });
      await settled();
      absent(waiting.slot.queryByText(GONE));
      expect(shimmers(waiting.slot)).toBeGreaterThan(0);
      waiting.slot.unmount();
    }

    queryClient.clear();
    seed();
    const { read, retry } = failedRead();
    const failed = await open(subPath, old, { catalogFile: forever, ...every(read) });
    await retry(failed.slot.container, "Try again");
    absent(failed.slot.queryByText(GONE));
    expect(shimmers(failed.slot)).toBeGreaterThan(0);
    failed.slot.unmount();
  }
  queryClient.clear();
  seed(0);
  const gone = await open("rules/nobody");
  await gone.slot.findByText(/This rule was deleted/);
  expect(gone.calls("rules").length).toBe(1);
});

test("moving from a checkout that is gone to a new one looks for that one too", async () => {
  failFast();
  for (const [gone, made] of [
    ["projects/proj_shop/src_old/AGENTS.md", "projects/proj_shop/src_new/AGENTS.md"],
    [`projects/at/${HOST}/%2Fold`, `projects/at/${HOST}/%2Fnew`],
  ] as const) {
    queryClient.clear();
    let read: () => unknown = async () => ({ projects: [] });
    const { slot, show } = await open(gone, world(), { documentSources: () => read() });
    await slot.findByText(/no longer in bb|No project in bb/);
    read = forever;
    show(made);
    await settled();
    absent(slot.queryByText(/no longer in bb|No project in bb/));
    expect(shimmers(slot)).toBeGreaterThan(0);
    slot.unmount();
  }
});

test("a failed refresh keeps the rules, a rule, a prompt and the plugin list", async () => {
  failFast();
  for (const [subPath, shown, method] of [
    ["rules", () => /Release checks/, "rules"],
    ["rules/release", () => "What it says", "rules"],
    ["plugins/mentions/file/instructions/note.md", () => "note.md", "file"],
    ["plugins/mentions/file/instructions/note.md", () => "note.md", "plugins"],
  ] as const) {
    queryClient.clear();
    let fail = false;
    const state = world();
    const answer = (handlers(state) as unknown as Record<string, () => unknown>)[method]!;
    const { slot } = await open(subPath, state, { [method]: () => (fail ? refuse() : answer()) });
    await slot.findAllByLabelText(shown());
    fail = true;
    await act(() => queryClient.refetchQueries({ queryKey: [method] }));
    await settled();
    expect(slot.getAllByLabelText(shown()).length).toBeGreaterThan(0);
    absent(slot.queryByText("Out of reach."));
    slot.unmount();
  }
});

test("a rule's readers shimmer until bb names them, and fall back to ids if it cannot", async () => {
  failFast();
  const state = world();
  state.rules.rules = [
    rule("release", "Release checks", {
      when: { hosts: [HOST], providers: ["codex"], models: [], projects: ["proj_shop"] },
    }),
  ];
  for (const subPath of ["rules", "rules/release"]) {
    queryClient.clear();
    const waiting = await open(subPath, state, { targets: forever });
    await waiting.slot.findAllByLabelText(subPath === "rules" ? /Release checks/ : "Name");
    expect(shimmers(waiting.slot)).toBeGreaterThan(0);
    expect(waiting.slot.container.innerHTML).not.toMatch(/>host_desk<|>proj_shop<|Unknown/);
    waiting.slot.unmount();
    queryClient.clear();
    const failed = await open(subPath, state, { targets: refuse });
    await waitFor(() => expect(failed.slot.container.textContent).toContain(HOST));
    expect(shimmers(failed.slot)).toBe(0);
    expect(failed.slot.container.innerHTML).not.toContain("Unknown");
    failed.slot.unmount();
  }
});

test("a server's project, places and answer shimmer until they are known", async () => {
  failFast();
  const state = world();
  state.servers = [{ ...server("con_docs", "Docs"), projectId: "proj_shop" }];
  state.found = [local("docs", { connection: "docs" })];
  const { slot } = await open("mcp/con_docs", state, {
    targets: forever,
    documentSources: forever,
    mcpHealth: forever,
  });
  await slot.findByText("Also set up in");
  expect(slot.container.textContent).not.toMatch(/proj_shop|host_desk|Checking/);
  expect(shimmers(slot)).toBe(4);
  slot.unmount();

  queryClient.clear();
  const { read, retry } = failedRead();
  const failed = await open("mcp/con_docs", state, { mcpHealth: read });
  await failed.slot.findByText("Could not check");
  await retry(failed.slot.container, "Try again");
  expect(shimmers(failed.slot)).toBe(1);
});

test("the sidebar indexes nested skill files in order without grouping lookalike names", async () => {
  const { projectFiles, folderOf } = await import("./sidebar.tsx");
  const root = ".agents/skills/format/";
  const nested = root + "skills/extra/";
  const similar = ".agents/skills/formatter/";
  const files = [
    root + "scripts/z.ts",
    similar + "SKILL.md",
    "AGENTS.md",
    root + "SKILL.md",
    nested + "SKILL.md",
    root + "scripts/a.ts",
    nested + "detail.md",
    "CLAUDE.md",
  ];
  const { rows, skills } = projectFiles(files, ["CLAUDE.md", root + "scripts/z.ts"]);
  expect(rows).toEqual(["AGENTS.md", similar + "SKILL.md", root + "SKILL.md", nested + "SKILL.md"]);
  expect(skills.get(similar)).toEqual([similar + "SKILL.md"]);
  expect(skills.get(nested)).toEqual([nested + "SKILL.md", nested + "detail.md"]);
  expect(skills.get(root)).toEqual([
    root + "SKILL.md",
    nested + "SKILL.md",
    root + "scripts/a.ts",
    nested + "detail.md",
  ]);
  const tree = folderOf(skills.get(root)!, root);
  expect(tree.files[0]?.name).toBe("SKILL.md");
  expect(tree.folders.map(({ name }) => name)).toEqual(["scripts", "skills"]);
  expect(tree.folders[1]?.inside.folders[0]?.inside.files.map(({ name }) => name)).toEqual([
    "SKILL.md",
    "detail.md",
  ]);
});

test("the sidebar reads a branch when it opens, and keeps what is open for the next visit", async () => {
  const panel = (await loaded).navPanels[0]!;
  const state = world();
  state.catalog.skills = Array.from({ length: 12 }, (_, index) => ({
    ...state.catalog.skills[0]!,
    name: `skill-${index}`,
  }));
  const sidebar = () =>
    renderSlot(
      { ...panel, component: panel.experimental_sidebar! },
      { subPath: "" },
      { rpc: handlers(state) as never },
    );
  const slot = sidebar();
  await slot.findByRole("button", { name: "Mentions" });
  absent(slot.queryByRole("link", { name: "skill-0" }));
  // The chevron opens the branch; the row itself is a link to its page.
  fireEvent.click(slot.getByRole("button", { name: "Open Skills" }));
  await slot.findByRole("link", { name: "skill-7" });
  absent(slot.queryByRole("link", { name: "skill-8" }));
  expect(slot.navigateCalls).toEqual([]);
  fireEvent.click(slot.getByRole("button", { name: "4 more" }));
  await slot.findByRole("link", { name: "skill-11" });
  slot.unmount();

  const again = sidebar();
  await again.findByRole("link", { name: "skill-11" });
  fireEvent.click(again.getByRole("button", { name: "Show fewer" }));
  absent(again.queryByRole("link", { name: "skill-11" }));
  const skills = again.getByRole("link", { name: "Skills" });
  skills.focus();
  fireEvent.keyDown(skills, { key: "ArrowLeft" });
  absent(again.queryByRole("link", { name: "skill-0" }));
  fireEvent.click(skills);
  expect(JSON.stringify(again.navigateCalls)).toContain("skills");
});

test("Add server says its name in a tooltip, and still opens its page", async () => {
  const panel = (await loaded).navPanels[0]!;
  const slot = renderSlot(
    { ...panel, component: panel.experimental_sidebar! },
    { subPath: "" },
    { rpc: handlers(world()) as never },
  );
  const add = await slot.findByRole("link", { name: "Add server" });
  absent(slot.queryByRole("tooltip"));
  act(() => add.focus());
  expect((await slot.findByRole("tooltip")).textContent).toBe("Add server");
  fireEvent.click(add);
  expect(JSON.stringify(slot.navigateCalls.at(-1))).toContain("mcp/add");
});

test("a link's own click handler runs first, and can keep the page", async () => {
  const panel = (await loaded).navPanels[0]!;
  const seen: boolean[] = [];
  const links = (
    <>
      <RouteLink
        route={{ page: "preview" }}
        onClick={(event) => {
          seen.push(event.defaultPrevented);
          event.preventDefault();
        }}
      >
        Stay
      </RouteLink>
      <RouteLink route={{ page: "preview" }} onClick={(event) => seen.push(event.defaultPrevented)}>
        Go
      </RouteLink>
    </>
  );
  const slot = renderSlot(
    { ...panel, component: () => <GoProvider page="rules">{links}</GoProvider> },
    { subPath: "rules" },
    { rpc: handlers(world()) as never },
  );
  fireEvent.click(slot.getByRole("link", { name: "Stay" }));
  expect(slot.navigateCalls).toEqual([]);
  fireEvent.click(slot.getByRole("link", { name: "Go" }));
  expect(JSON.stringify(slot.navigateCalls.at(-1))).toContain("preview");
  expect(seen).toEqual([false, false]);
});

test("the sidebar's lists say when they could not be read, and Retry shows them loading", async () => {
  failFast();
  const panel = (await loaded).navPanels[0]!;
  const sidebar = (overrides: object, subPath = "") =>
    renderSlot(
      { ...panel, component: panel.experimental_sidebar! },
      { subPath },
      { rpc: { ...handlers(world()), ...overrides } as never },
    );
  for (const [method, subPath] of [
    ["documentSources", ""],
    ["plugins", ""],
    ["rules", "rules/release"],
    ["catalog", "skills/changelog/SKILL.md"],
    ["mcpServers", ""],
  ] as const) {
    queryClient.clear();
    const { read, retry } = failedRead();
    const slot = sidebar({ [method]: read }, subPath);
    await settled();
    expect(shimmers(slot)).toBe(0);
    await retry(slot.container);
    expect(shimmers(slot)).toBeGreaterThan(0);
    slot.unmount();
  }

  // A list already shown stays under the note.
  queryClient.clear();
  let read: () => unknown = async () => projects;
  const slot = sidebar({ documentSources: () => read() });
  await slot.findByText("shop");
  read = refuse;
  await act(() => queryClient.refetchQueries({ queryKey: ["documentSources"] }));
  await slot.findByText("Could not list projects");
  expect(slot.getByText("shop")).toBeTruthy();
  read = forever;
  fireEvent.click(slot.getByRole("button", { name: /Retry/ }));
  await settled();
  absent(slot.queryByText("Could not list projects"));
  expect(slot.getByText("shop")).toBeTruthy();
});

test("a project's files stay after a failed refresh, and a cut-off list never says no file matches", async () => {
  failFast();
  let read: () => unknown = async () => ({ ...files, truncated: true });
  const { slot } = await open("projects/proj_shop", world(), {
    ...project,
    documentFiles: () => read(),
  });
  await slot.findByRole("link", { name: "AGENTS.md" });
  read = refuse;
  await act(() => queryClient.refetchQueries({ queryKey: ["documentFiles"] }));
  await settled();
  expect(slot.getByRole("link", { name: "AGENTS.md" })).toBeTruthy();
  type(slot.getByRole("searchbox", { name: "Search file names" }), "zzz");
  absent(slot.queryByText("No file matches."));
  slot.unmount();

  queryClient.clear();
  read = async () => files;
  const whole = await open("projects/proj_shop", world(), {
    ...project,
    documentFiles: () => read(),
  });
  await whole.slot.findByRole("link", { name: "AGENTS.md" });
  type(whole.slot.getByRole("searchbox", { name: "Search file names" }), "zzz");
  expect(whole.slot.getByText("No file matches.")).toBeTruthy();
});

test("rows load under the same headings, in rows of the same size", async () => {
  const shape = (slot: { container: Element }) => {
    const row = slot.container.querySelector("li[class*='border-b']")!;
    return {
      head: row.closest("ul")!.previousElementSibling?.textContent,
      sizes: row.className.split(" ").filter((name) => /(?:min-h|px)-/.test(name)),
    };
  };
  for (const [subPath, method, name] of [
    ["rules", "rules", "Release checks"],
    ["skills", "catalog", "changelog"],
  ] as const) {
    queryClient.clear();
    const waiting = await open(subPath, world(), { [method]: forever });
    await settled();
    const before = shape(waiting.slot);
    waiting.slot.unmount();
    queryClient.clear();
    const { slot } = await open(subPath);
    await slot.findByText(name);
    expect(before).toEqual(shape(slot));
    slot.unmount();
  }
});

test("pages that find nothing say so only once everything was read", async () => {
  failFast();
  for (const [subPath, method, nothing] of [
    ["attention", "catalogShadows", "Nothing needs you."],
    ["attention", "catalog", "Nothing needs you."],
    ["duplicates", "documentSources", "Nothing is set up twice."],
    ["duplicates", "mcpScan", "Nothing is set up twice."],
    ["mcp/move", "mcpScan", "Every server your agents use is in bb."],
    ["mcp/move", "mcpMachines", "Every server your agents use is in bb."],
  ] as const) {
    queryClient.clear();
    const waiting = await open(subPath, world(), { [method]: forever });
    await settled();
    absent(waiting.slot.queryByText(nothing));
    expect(shimmers(waiting.slot)).toBeGreaterThan(0);
    waiting.slot.unmount();
    queryClient.clear();
    const { read, retry } = failedRead();
    const failed = await open(subPath, world(), { [method]: read });
    await retry(failed.slot.container, "Try again");
    absent(failed.slot.queryByText(nothing));
    expect(shimmers(failed.slot)).toBeGreaterThan(0);
    failed.slot.unmount();
    queryClient.clear();
    const { slot } = await open(subPath);
    await slot.findByText(nothing);
    slot.unmount();
  }
});

test("a failed Preview is tried again from the read that failed", async () => {
  failFast();
  for (const method of ["targets", "documentSources", "preview"]) {
    queryClient.clear();
    let read: () => unknown = refuse;
    const { slot } = await open("preview", world(), { [method]: () => read() });
    const again = await slot.findByRole("button", { name: "Try again" });
    expect(shimmers(slot)).toBe(0);
    read = forever;
    fireEvent.click(again);
    await settled();
    absent(slot.queryByText("Out of reach."));
    expect(shimmers(slot)).toBeGreaterThan(0);
    slot.unmount();
  }
});

test("Preview waits for the projects instead of leaving out the saved one", async () => {
  failFast();
  setChoice({ projectId: "proj_shop" });
  const { slot, calls } = await open("preview", world(), { documentSources: refuse });
  await slot.findByRole("button", { name: "Try again" });
  absent(slot.queryByText("No project"));
  expect(calls("preview")).toEqual([]);
  setChoice({ projectId: null });
});

test("one Try again reads everything that failed on the attention page", async () => {
  failFast();
  const reads = { catalog: 0, targets: 0, mcpServers: 0 };
  const failing = Object.fromEntries(
    Object.keys(reads).map((method) => [
      method,
      () => {
        reads[method as keyof typeof reads]++;
        return refuse();
      },
    ]),
  );
  const { slot } = await open("attention", world(), failing);
  const again = await slot.findByRole("button", { name: "Try again" });
  await settled();
  expect(reads).toEqual({ catalog: 1, targets: 1, mcpServers: 1 });
  fireEvent.click(again);
  await settled();
  expect(reads).toEqual({ catalog: 2, targets: 2, mcpServers: 2 });
});

test("a compared skill keeps its diff after a failed refresh, and a failed one can be read again", async () => {
  failFast();
  const { id: sourceId, hostId, rootPath } = SHOP;
  const source = { projectId: "proj_shop", sourceId, hostId, rootPath };
  const directory = ".agents/skills/changelog";
  let read: () => unknown = refuse;
  const { slot } = await open("duplicates", world(), {
    ...project,
    projectDuplicates: async () => ({
      lines: [],
      skills: [{ name: "changelog", directory, source, differing: 1, files: 1 }],
    }),
    catalogFile: async () => ({ content: "Mine.\n" }),
    readDocument: () => read(),
  });
  fireEvent.click(await slot.findByRole("button", { name: "Compare" }));
  await slot.findByText("Out of reach.");
  read = async () => ({ content: "Theirs.\n", sha256: SHA, readOnly: null });
  fireEvent.click(slot.getByRole("button", { name: "Try again" }));
  await slot.findByText("Yours, then shop's");
  read = refuse;
  await act(() => queryClient.refetchQueries({ queryKey: ["readDocument"] }));
  await settled();
  absent(slot.queryByText("Out of reach."));
  expect(slot.getByText("Yours, then shop's")).toBeTruthy();
});

test("a catalog that was not published yet is no warning", () => {
  const { catalog, rules } = world();
  const issues = issuesOf({
    catalog: { ...catalog, published: null },
    rules,
    shadows: [],
    targets,
    servers: [],
    health: new Map(),
  });
  expect(issues).toEqual([]);
});

/** Opens a page in the rich editor, to click the links in its text. */
async function openText(subPath: string, read: Record<string, unknown>) {
  setSourceMode(false);
  const page = await open(subPath, undefined, read);
  const click = async (name: string) =>
    fireEvent.click(await waitFor(() => page.slot.getByText(name, { selector: "a" })));
  return { ...page, click, went: () => page.slot.navigateCalls };
}

test("a click opens a web link in bb, a skill's file in the page, and a missing file nowhere", async () => {
  const content =
    "Read [notes](https://example.com/notes), [tone](references/tone.md) and [gone](gone.md).";
  const { slot, click, went, asked } = await openText("skills/changelog/SKILL.md", {
    catalogFile: async () => ({ content, sha256: SHA }),
  });
  await click("gone");
  await settled();
  expect(went()).toEqual([]);
  await click("notes");
  expect(asked()).toContain('"https://example.com/notes"');
  await click("tone");
  await waitFor(() => expect(asked()).toContain("skills/changelog/references/tone.md"));
  expect(went()).toHaveLength(2);
  absent(slot.queryByRole("alertdialog"));
});

test("a link to a file asks about unsaved text first", async () => {
  const content = "Read [tone](references/tone.md).";
  const { slot, click, went, asked } = await openText("skills/changelog/SKILL.md", {
    catalogFile: async () => ({ content, sha256: SHA }),
  });
  await waitFor(() => slot.getByText("tone", { selector: "a" }));
  act(() => setSourceMode(true));
  type(await slot.findByRole("textbox", { name: "SKILL.md" }), `${content}\n\nUnsaved.`);
  act(() => setSourceMode(false));
  await click("tone");
  const dialog = await slot.findByRole("alertdialog");
  expect(went()).toEqual([]);
  fireEvent.click(within(dialog).getByRole("button", { name: "Discard" }));
  await waitFor(() => expect(asked()).toContain("references/tone.md"));
});

const GUIDE = ".agents/skills/example/SKILL.md";
const shopText = {
  ...project,
  readDocument: async () => ({
    content: `See [guide](${GUIDE}) and [rules](CLAUDE.md).`,
    sha256: SHA,
  }),
};
const shopFiles = { ...files, files: ["AGENTS.md", "CLAUDE.md", GUIDE], missing: ["CLAUDE.md"] };

test("a link in a project's file opens the files the checkout has, once the list says so", async () => {
  let answer = (_list: typeof files) => {};
  const { click, went, asked } = await openText("projects/proj_shop/src_desk/AGENTS.md", {
    ...shopText,
    documentFiles: () => new Promise<typeof files>((resolve) => (answer = resolve)),
  });
  await click("guide");
  await settled();
  expect(went()).toEqual([]);
  await act(async () => answer(shopFiles));
  await waitFor(() => expect(asked()).toContain(GUIDE));
  await click("rules");
  await settled();
  expect(went()).toHaveLength(1);
});

test("a link whose list arrives after its page was left opens nothing", async () => {
  let answer = (_list: typeof files) => {};
  const { slot, click, show, went } = await openText("projects/proj_shop/src_desk/AGENTS.md", {
    ...shopText,
    documentFiles: () => new Promise<typeof files>((resolve) => (answer = resolve)),
  });
  await click("guide");
  show("rules");
  await slot.findByText("Voice");
  await act(async () => answer(shopFiles));
  await settled();
  expect(went()).toEqual([]);
});

test("a link to a tool's description opens the tool's page", async () => {
  const content = "See [the tool](tools/mention.md) and [the note](note.md).";
  const { click, asked } = await openText("plugins/mentions/file/instructions/other.md", {
    plugins: async () => ({
      plugins: [
        {
          id: "mentions",
          name: "Mentions",
          status: "running",
          readOnly: null,
          tools: [{ name: "mention" }],
          files: ["other.md", "note.md", "tools/mention.md"].map((name) => ({
            path: `instructions/${name}`,
            kind: "prompt",
            tool: null,
            chars: 20,
          })),
        },
      ],
    }),
    file: async () => ({ content, placeholders: [], maxChars: null }),
  });
  await click("the tool");
  await waitFor(() => expect(asked()).toContain("plugins/mentions/tool/mention"));
  await click("the note");
  await waitFor(() => expect(asked()).toContain("plugins/mentions/file/instructions/note.md"));
});

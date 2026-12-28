import { beforeEach, expect, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";
import { experimental_PluginRpcRefusal } from "@get-bb/plugin-sdk";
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
const { resetDraftsForTest } = await import("./drafts.ts");
const { setSourceMode } = await import("./text.tsx");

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
  const dialog = await slot.findByRole("alertdialog", {
    name: "Discard changes to Release checks?",
  });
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
  expect(
    await slot.findByRole("alertdialog", { name: "Discard changes to Release checks?" }),
  ).toBeTruthy();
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
    { connection: "docs", places: [{ hostId: HOST, key: "key_docs" }] } as never,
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

import { installDom } from "@bb-plugins/testing";
import { beforeEach, expect, test } from "bun:test";
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import { Profiler, type ComponentType } from "react";
import { experimental_PluginRpcRefusal } from "@get-bb/plugin-sdk";
import { readOnlyRefusal } from "../../shared/block.ts";
import type { CatalogListing, PublishOutcome } from "../contract.ts";

installDom();
const { fireEvent, waitFor, within } = await import("@testing-library/react");
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { queryClient } = await import("../../app/query.ts");
const { resetSourceLiveUpdatesForTest } = await import("../../app/app.tsx");
const { resetCatalogDraftsForTest } = await import("./state.ts");
const { resetRulesDraftForTest } = await import("../../app/rules.tsx");

beforeEach(() => {
  queryClient.clear();
  resetSourceLiveUpdatesForTest();
  resetCatalogDraftsForTest();
  resetRulesDraftForTest();
});

const sha = (char: string) => char.repeat(64);

const published: PublishOutcome = {
  ok: true,
  at: 1,
  report: {
    linked: [],
    relinked: [],
    unlinked: [],
    unchanged: 2,
    agentsMd: "unchanged",
    conflicts: [],
    failed: [],
    deferred: [],
    removed: 0,
  },
  problems: [],
  warnings: [],
};

function listing(overrides: Partial<CatalogListing> = {}): CatalogListing {
  return {
    revision: 3,
    sourcePath: "/data/plugins/agent-instructions/source",
    conflicts: [],
    docs: [
      {
        id: "doc_shared",
        name: "Shared",
        enabled: true,
        characters: 13,
        sha256: sha("d"),
      },
    ],
    skills: [
      {
        name: "dev",
        description: "Engineering workflow",
        enabled: true,
        treeSha: sha("t"),
        files: [
          { path: "SKILL.md", executable: false, size: 40, text: true },
          { path: "scripts/run.sh", executable: true, size: 20, text: true },
          { path: "logo.png", executable: false, size: 100, text: false },
        ],
      },
      {
        name: "mcp",
        description: "My MCP notes",
        enabled: false,
        treeSha: sha("u"),
        files: [{ path: "SKILL.md", executable: false, size: 30, text: true }],
      },
    ],
    deleted: [{ kind: "skill", key: "old", name: "old", at: 1 }],
    published,
    ...overrides,
  };
}

type Call = { method: string; input: unknown };

const storedRules = [
  {
    id: "rule_steer",
    name: "Agent message steering",
    enabled: true,
    instructions: "Pass --mode steer.",
    when: { hosts: [], providers: [], models: [], projects: [] },
  },
  {
    id: "rule_git",
    name: "Git via Codex",
    enabled: false,
    instructions: "Delegate Git.",
    when: { hosts: [], providers: ["claude-code"], models: [], projects: [] },
  },
];

/** A fake catalog server: files by path, and every RPC call in order. */
function server(overrides: Record<string, (input: never) => unknown> = {}) {
  const calls: Call[] = [];
  const files: Record<string, { content: string | null; sha256: string | null }> = {
    "dev/scripts/run.sh": { content: "#!/bin/sh\necho hi\n", sha256: sha("1") },
    "dev/SKILL.md": { content: "---\nname: dev\n---\nBody\n", sha256: sha("2") },
    "dev/logo.png": { content: null, sha256: sha("3") },
    doc_shared: { content: "Shared text.\n", sha256: sha("d") },
  };
  const record = (method: string, handler: (input: never) => unknown) => (input: unknown) => {
    calls.push({ method, input });
    return handler(input as never);
  };
  const rpc = {
    catalog: record("catalog", () => listing()),
    catalogShadows: record("catalogShadows", () => ({
      checked: true,
      shadows: [{ name: "mcp", owner: "plugin bb-guide" }],
    })),
    catalogFile: record("catalogFile", (input: { doc?: string; skill?: string; path?: string }) => {
      const file = files[input.doc ?? `${input.skill}/${input.path}`] ?? {
        content: "",
        sha256: null,
      };
      return { ...file, size: file.content?.length ?? 100, executable: false };
    }),
    changeCatalog: record("changeCatalog", () => ({
      outcome: "saved",
      revision: 4,
      sha256: sha("9"),
      warnings: [],
      published: { ...published, at: 2 },
    })),
    publishCatalog: record("publishCatalog", () => published),
    // Past any revision the module-level rules draft saw in other tests.
    rules: record("rules", () => ({ revision: 1_000_000, rules: storedRules })),
    targets: record("targets", () => ({
      hosts: [],
      providers: [{ id: "claude-code", name: "Claude Code" }],
      projects: [],
    })),
    ...Object.fromEntries(
      Object.entries(overrides).map(([method, handler]) => [method, record(method, handler)]),
    ),
  };
  return { rpc, calls, files };
}

async function panel() {
  const app = await loadPluginApp(() => import("../../app/app.tsx"));
  return app.navPanels[0]!;
}

async function page(subPath: string, fake = server()) {
  return renderSlot(await panel(), { subPath }, { rpc: fake.rpc as never });
}

async function sidebar(subPath: string, fake = server()) {
  const Sidebar = (await panel()).experimental_sidebar as ComponentType<PluginNavPanelProps>;
  return renderSlot({ component: Sidebar }, { subPath }, { rpc: fake.rpc as never });
}

const changes = (calls: Call[]) => calls.filter((c) => c.method === "changeCatalog");

test("the sidebar lists docs and skills with their state, and the filter narrows them", async () => {
  const tab = await sidebar("global/skills/dev/SKILL.md");
  const nav = await tab.findByRole("navigation", { name: "Catalog" });
  expect(within(nav).getByRole("button", { name: /Shared/ })).toBeTruthy();
  const mcp = nav.querySelector('[data-skill="mcp"]')!;
  await waitFor(() => expect(mcp.textContent).toContain("shadows"));
  expect(mcp.textContent).toContain("off");
  expect(within(nav).getByRole("button", { name: "scripts/run.sh" })).toBeTruthy();
  expect(tab.getByText("2 skills · 1 doc")).toBeTruthy();
  expect(tab.getByText("Published")).toBeTruthy();

  fireEvent.change(tab.getByRole("searchbox", { name: "Filter the catalog" }), {
    target: { value: "run.sh" },
  });
  expect(nav.querySelector('[data-skill="mcp"]')).toBeNull();
  expect(nav.querySelector('[data-skill="dev"]')).toBeTruthy();
  expect(within(nav).queryByRole("button", { name: /Shared/ })).toBeNull();
  tab.unmount();
});

test("the catalog filter keeps focus and applies text typed before the listing arrives", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const tab = await sidebar(
    "global",
    server({
      catalog: async () => {
        await gate;
        return listing();
      },
    }),
  );
  try {
    const filter = tab.getByRole("searchbox", { name: "Filter the catalog" });
    filter.focus();
    fireEvent.change(filter, { target: { value: "run.sh" } });
    expect(tab.queryByRole("navigation", { name: "Catalog" })).toBeNull();
    release();
    const nav = await tab.findByRole("navigation", { name: "Catalog" });
    expect(document.activeElement).toBe(filter);
    expect(nav.querySelector('[data-skill="mcp"]')).toBeNull();
    expect(within(nav).getByRole("button", { name: "scripts/run.sh" })).toBeTruthy();
  } finally {
    release();
    tab.unmount();
  }
});

test("collapsed skills mount files on first expansion or a path match and keep them on clear", async () => {
  const tab = await sidebar("global");
  try {
    await tab.findByRole("navigation", { name: "Catalog" });
    const filter = tab.getByRole("searchbox", { name: "Filter the catalog" });
    const dev = tab.container.querySelector<HTMLDetailsElement>('[data-skill="dev"]')!;
    const mcp = tab.container.querySelector<HTMLDetailsElement>('[data-skill="mcp"]')!;
    expect(tab.container.querySelectorAll("details button")).toHaveLength(0);
    fireEvent.click(mcp.querySelector("summary")!);
    await within(mcp).findByRole("button", { name: "SKILL.md" });
    expect(dev.querySelectorAll("button")).toHaveLength(0);
    fireEvent.change(filter, { target: { value: "RUN.sh" } });
    expect(dev.open).toBe(true);
    fireEvent.change(filter, { target: { value: "" } });
    expect(dev.open).toBe(true);
    fireEvent.click(within(dev).getByRole("button", { name: "scripts/run.sh" }));
    expect(tab.navigateCalls.at(-1)).toMatchObject({
      options: { subPath: "global/skills/dev/scripts/run.sh" },
    });
  } finally {
    tab.unmount();
  }
});

test("an encoded doc id from bb's router opens that doc", async () => {
  const slot = await page("global/docs/doc%5Fshared");
  await slot.findByRole("heading", { name: "Shared" });
  slot.unmount();
});

test("an old source-file link under global opens the overview", async () => {
  const slot = await page("global/proj_dotfiles/src_mac/.dotfiles/.agents/instructions/shared.md");
  await slot.findByText("Instructions and skills for every agent");
  slot.unmount();
});

test("a save sends the version it was typed over, then marks the file saved", async () => {
  const fake = server();
  const slot = await page("global/skills/dev/scripts/run.sh", fake);
  const tab = await sidebar("global/skills/dev/scripts/run.sh", fake);
  const editor = await slot.findByRole("textbox", { name: "scripts/run.sh" });
  fireEvent.change(editor, { target: { value: "#!/bin/sh\necho bye\n" } });
  await waitFor(() => expect(tab.container.querySelector('[data-slot="status-dot"]')).toBeTruthy());

  fireEvent.click(slot.getByRole("button", { name: "Save" }));
  await slot.findByText("Saved. Agents get it in their next session.");
  expect(changes(fake.calls).at(-1)?.input).toEqual({
    op: "saveFile",
    skill: "dev",
    path: "scripts/run.sh",
    content: "#!/bin/sh\necho bye\n",
    expectedSha256: sha("1"),
  });
  await waitFor(() => expect(tab.container.querySelector('[data-slot="status-dot"]')).toBeNull());
  slot.unmount();
  tab.unmount();
});

test("a file changed elsewhere keeps the draft and asks before overwriting", async () => {
  const fake = server({ changeCatalog: () => ({ outcome: "conflict", message: "Changed" }) });
  const slot = await page("global/skills/dev/scripts/run.sh", fake);
  fireEvent.change(await slot.findByRole("textbox", { name: "scripts/run.sh" }), {
    target: { value: "mine\n" },
  });
  fake.files["dev/scripts/run.sh"] = { content: "theirs\n", sha256: sha("5") };
  fireEvent.click(slot.getByRole("button", { name: "Save" }));
  await slot.findByText("This file changed on disk after you started editing.");
  expect(slot.getByRole("textbox", { name: "scripts/run.sh" })).toHaveProperty("value", "mine\n");
  expect(slot.getByRole("button", { name: "Save" })).toHaveProperty("disabled", true);

  fireEvent.click(slot.getByRole("button", { name: "Overwrite with mine" }));
  await waitFor(() =>
    expect(changes(fake.calls).at(-1)?.input).toMatchObject({
      content: "mine\n",
      expectedSha256: sha("5"),
    }),
  );
  slot.unmount();
});

test("a failed publish after a save says so and can be retried", async () => {
  const fake = server({
    changeCatalog: () => ({
      outcome: "saved",
      revision: 4,
      sha256: sha("9"),
      warnings: [],
      published: { ok: false, at: 2, error: "disk full" },
    }),
  });
  const slot = await page("global/docs/doc_shared", fake);
  await slot.findByRole("heading", { name: "Shared" });
  fireEvent.click(slot.getByRole("switch", { name: "Shared on" }));
  await slot.findByText(/Turned off, but publishing did not finish: disk full/);
  fireEvent.click(slot.getByRole("button", { name: "Retry publish" }));
  await slot.findByText("Turned off. Agents get it in their next session.");
  expect(fake.calls.some((c) => c.method === "publishCatalog")).toBe(true);
  slot.unmount();
});

test("binary files are shown read-only", async () => {
  const slot = await page("global/skills/dev/logo.png");
  await slot.findByText(/not editable text \(100 bytes\)/);
  expect(slot.queryByRole("textbox")).toBeNull();
  expect(slot.getByRole("button", { name: "Delete file" })).toBeTruthy();
  slot.unmount();
});

test("deleting a skill asks first, then returns to the overview with a restore hint", async () => {
  const fake = server();
  const slot = await page("global/skills/dev/SKILL.md", fake);
  fireEvent.click(await slot.findByRole("button", { name: "Delete skill" }));
  expect(changes(fake.calls)).toHaveLength(0);
  fireEvent.click(slot.getByRole("button", { name: "Delete dev" }));
  await waitFor(() => expect(slot.navigateCalls.at(-1)?.method).toBe("toPluginPanel"));
  expect(changes(fake.calls).at(-1)?.input).toEqual({
    op: "deleteSkill",
    name: "dev",
    expectedTreeSha: sha("t"),
  });
  expect(slot.navigateCalls.at(-1)).toEqual({
    method: "toPluginPanel",
    path: "instructions",
    options: { subPath: "global" },
  });
  slot.unmount();
  const overview = await page("global", fake);
  await overview.findByText("Deleted dev. Restore it from Recently deleted.");
  overview.unmount();
});

test("a new skill opens its SKILL.md, and a refused name shows why", async () => {
  let refuse = true;
  const fake = server({
    changeCatalog: () =>
      refuse
        ? { outcome: "invalid", errors: ["mcp would hide the mcp skill from bb-guide"] }
        : { outcome: "saved", revision: 5, warnings: [], published },
  });
  const tab = await sidebar("global", fake);
  fireEvent.click(await tab.findByRole("button", { name: "+ New skill" }));
  fireEvent.change(tab.getByRole("textbox", { name: "Skill name" }), {
    target: { value: "mcp" },
  });
  fireEvent.change(tab.getByRole("textbox", { name: "Skill description" }), {
    target: { value: "Mine" },
  });
  fireEvent.click(tab.getByRole("button", { name: "Create" }));
  await tab.findByText("mcp would hide the mcp skill from bb-guide");

  refuse = false;
  fireEvent.change(tab.getByRole("textbox", { name: "Skill name" }), {
    target: { value: "notes" },
  });
  fireEvent.click(tab.getByRole("button", { name: "Create" }));
  await waitFor(() =>
    expect(tab.navigateCalls.at(-1)).toEqual({
      method: "toPluginPanel",
      path: "instructions",
      options: { subPath: "global/skills/notes/SKILL.md" },
    }),
  );
  expect(changes(fake.calls).at(-1)?.input).toEqual({
    op: "createSkill",
    name: "notes",
    description: "Mine",
  });
  tab.unmount();
});

test("a deleted skill can be restored from the sidebar", async () => {
  const fake = server();
  const tab = await sidebar("global", fake);
  const deleted = await tab.findByRole("region", { name: "Recently deleted" });
  fireEvent.click(within(deleted).getByRole("button", { name: "Restore" }));
  await waitFor(() =>
    expect(changes(fake.calls).at(-1)?.input).toEqual({ op: "restore", kind: "skill", key: "old" }),
  );
  tab.unmount();
});

test("typing back to the old text while a save runs keeps that text as unsaved", async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const fake = server({
    changeCatalog: async () => {
      await gate;
      return { outcome: "saved", revision: 4, sha256: sha("9"), warnings: [], published };
    },
  });
  const slot = await page("global/skills/dev/scripts/run.sh", fake);
  const editor = await slot.findByRole("textbox", { name: "scripts/run.sh" });
  const original = "#!/bin/sh\necho hi\n";
  fireEvent.change(editor, { target: { value: "B\n" } });
  fireEvent.click(slot.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(changes(fake.calls)).toHaveLength(1));
  fireEvent.change(editor, { target: { value: original } });
  fake.files["dev/scripts/run.sh"] = { content: "B\n", sha256: sha("9") };
  release();
  await waitFor(() =>
    expect(slot.getByRole("button", { name: "Save" })).toHaveProperty("disabled", false),
  );
  expect(slot.getByRole("textbox", { name: "scripts/run.sh" })).toHaveProperty("value", original);
  slot.unmount();
});

test("Global is the first editor and lists the rules with their scope", async () => {
  const tab = await sidebar("");
  const editors = await tab.findByRole("tablist", { name: "Instruction editors" });
  expect(
    within(editors)
      .getAllByRole("tab")
      .map((b) => b.textContent),
  ).toEqual(["Global", "Projects", "Plugin prompts"]);
  expect(within(editors).getByRole("tab", { name: "Global" }).getAttribute("aria-selected")).toBe(
    "true",
  );
  const rules = await tab.findByRole("region", { name: "Rules" });
  const git = await within(rules).findByRole("button", { name: /Git via Codex/ });
  // The scope names the provider once bb's targets load.
  await waitFor(() => expect(git.textContent).toBe("Git via CodexoffClaude Code"));
  expect(within(rules).getByRole("button", { name: /Agent message steering/ }).textContent).toBe(
    "Agent message steering",
  );
  fireEvent.click(git);
  expect(tab.navigateCalls.at(-1)).toEqual({
    method: "toPluginPanel",
    path: "instructions",
    options: { subPath: "global/rules/rule_git" },
  });
  tab.unmount();
});

test("Rules reserves a non-interactive button row until New rule loads", async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const tab = await sidebar(
    "global",
    server({
      rules: async () => {
        await gate;
        return { revision: 1_000_000, rules: [] };
      },
    }),
  );
  const rules = await tab.findByRole("region", { name: "Rules" });
  expect(within(rules).queryByRole("button")).toBeNull();
  // The shared row applies its compact touch height only to buttons and links.
  expect(rules.querySelector('button[data-size="row"]')).toHaveProperty("disabled", true);
  release();
  const add = await within(rules).findByRole("button", { name: "+ New rule" });
  expect(add.getAttribute("data-size")).toBe("row");
  expect(add).toHaveProperty("disabled", false);
  tab.unmount();
});

test("a new rule from the Global sidebar opens it in the rules editor", async () => {
  const tab = await sidebar("global");
  const rules = await tab.findByRole("region", { name: "Rules" });
  fireEvent.click(await within(rules).findByRole("button", { name: "+ New rule" }));
  expect(within(rules).getByRole("button", { name: "Untitled rule" })).toBeTruthy();
  expect(tab.navigateCalls.at(-1)).toMatchObject({
    method: "toPluginPanel",
    options: { subPath: expect.stringMatching(/^global\/rules\/rule_/) },
  });
  tab.unmount();
});

test("the bare panel path opens the Global overview", async () => {
  const slot = await page("");
  await slot.findByText("/data/plugins/agent-instructions/source");
  expect(slot.queryByRole("button", { name: "Add rule" })).toBeNull();
  expect(slot.container.querySelector("[data-rule]")).toBeNull();
  slot.unmount();
});

test("overview and sidebar surface sync conflicts, and editor footer shows path without char count", async () => {
  const fake = server({
    catalog: () =>
      listing({ conflicts: ["conflicts/dev-mac-20261126-043000/instructions/shared.md"] }),
  });
  const overview = await page("global", fake);
  await overview.findByText(/1 sync conflict saved under/);
  overview.unmount();

  const tab = await sidebar("global", fake);
  await tab.findByText("1 sync conflict in conflicts/");
  tab.unmount();

  const editor = await page("global/skills/dev/scripts/run.sh", fake);
  await editor.findByText("skills/dev/scripts/run.sh");
  expect(editor.queryByText(/chars/)).toBeNull();
  editor.unmount();

  const docEditor = await page("global/docs/doc_shared", fake);
  await docEditor.findByText("instructions/doc_shared.md");
  docEditor.unmount();
});

test("the overview says when publishing is blocked, and still shows the catalog", async () => {
  const fake = server({
    catalog: () =>
      listing({ blocked: "Leftover backup folder(s) sit beside source/.", published: null }),
  });
  const overview = await page("global", fake);
  await overview.findByText("Publishing and mirror sync are blocked");
  overview.getByText("Leftover backup folder(s) sit beside source/.");
  await overview.findByText("/data/plugins/agent-instructions/source");
  expect(overview.queryByText(/Not published since bb started/)).toBeNull();
  overview.unmount();
});

test("the sidebar shows the block in place of the publish state and disables Publish", async () => {
  const reason = "Leftover backup folder(s) sit beside source/. Confirm source/ and reload.";
  const fake = server({
    catalog: () => listing({ blocked: reason, readOnly: true, published: null }),
    rules: () => ({ revision: 2_000_000, rules: storedRules, blocked: reason, readOnly: true }),
  });
  const tab = await sidebar("global", fake);
  await tab.findByText("Publishing blocked");
  expect(tab.queryByText("Not published since bb started")).toBeNull();
  expect(tab.getByRole("button", { name: "Publish" })).toHaveProperty("disabled", true);
  expect(tab.getByText("Read-only: edits, publishing, and mirror sync are blocked")).toBeTruthy();
  expect(tab.getByText(reason)).toBeTruthy();
  // Nothing in the sidebar can create, restore, or remove while edits are refused.
  await tab.findByRole("button", { name: "+ New rule" });
  for (const name of ["+ New doc", "+ New skill", "+ New rule", "Restore", "Remove"]) {
    expect(tab.getByRole("button", { name })).toHaveProperty("disabled", true);
  }
  tab.unmount();
});

test("a read-only catalog disables the doc editor's edits", async () => {
  const fake = server({
    catalog: () =>
      listing({
        blocked: "Leftover backup folder(s) sit beside source/. Reload after resolving.",
        readOnly: true,
      }),
  });
  const editor = await page("global/docs/doc_shared", fake);
  await editor.findByText("instructions/doc_shared.md");
  await editor.findByText("Read-only: edits, publishing, and mirror sync are blocked");
  expect(editor.getByRole("button", { name: "Rename" })).toHaveProperty("disabled", true);
  expect(editor.getByRole("button", { name: "Delete doc" })).toHaveProperty("disabled", true);
  expect(editor.getByRole("switch", { name: "Shared on" })).toHaveProperty("disabled", true);
  expect(editor.getByRole("textbox", { name: "Shared" }).getAttribute("contenteditable")).toBe(
    "false",
  );
  expect(changes(fake.calls)).toEqual([]);
  editor.unmount();
});

test("a read-only catalog disables a skill file's edits, and Ctrl+S saves nothing", async () => {
  const fake = server({
    catalog: () =>
      listing({
        blocked: "Leftover backup folder(s) sit beside source/. Reload after resolving.",
        readOnly: true,
      }),
  });
  const editor = await page("global/skills/dev/scripts/run.sh", fake);
  const text = await editor.findByRole("textbox", { name: "scripts/run.sh" });
  await editor.findByText("Read-only: edits, publishing, and mirror sync are blocked");
  expect(text).toHaveProperty("readOnly", true);
  for (const name of ["New file", "Delete file", "Save"]) {
    expect(editor.getByRole("button", { name })).toHaveProperty("disabled", true);
  }
  // Even an edit that reaches the draft is not sent.
  fireEvent.change(text, { target: { value: "echo changed\n" } });
  fireEvent.keyDown(text, { key: "s", ctrlKey: true });
  await new Promise((r) => setTimeout(r, 20));
  expect(changes(fake.calls)).toEqual([]);
  // Revert never reaches the server, so it stays available.
  expect(editor.getByRole("button", { name: "Revert" })).toHaveProperty("disabled", false);
  editor.unmount();
});

const refuseEdits = () => {
  throw new experimental_PluginRpcRefusal(
    readOnlyRefusal(
      "Leftover backup folder(s) sit beside source/ in /data/plugins/agent-instructions (.source-backup-aaaaaa).",
    ),
  );
};

/**
 * A server whose store turns read-only when an edit is refused, as the plugin's does, and whose
 * block `clear()` lifts; the listing reports the block only once refetched.
 */
function refusingServer(overrides: Record<string, (input: never) => unknown> = {}) {
  const reason = "source/ awaits restore from a backup. Reload to retry.";
  let block: { blocked?: string; readOnly?: boolean } = {};
  const fake = server({
    catalog: () => listing(block),
    changeCatalog: () => {
      block = { blocked: reason, readOnly: true };
      return refuseEdits();
    },
    ...overrides,
  });
  return {
    fake,
    /** Lifts the block, later than the refusal, and refetches the listing. */
    clear: async () => {
      await new Promise((r) => setTimeout(r, 5));
      block = {};
      await queryClient.invalidateQueries({ queryKey: ["catalog"] });
    },
    /** Raises the block again, with no edit refused, and refetches the listing. */
    raise: async () => {
      block = { blocked: reason, readOnly: true };
      await queryClient.invalidateQueries({ queryKey: ["catalog"] });
    },
  };
}

test("a doc save refused as read-only drops the edit and says so briefly", async () => {
  const { fake } = refusingServer();
  const slot = await page("global/docs/doc_shared", fake);
  const tab = await sidebar("global/docs/doc_shared", fake);
  await slot.findByText("instructions/doc_shared.md");
  const source = sourceTextbox(slot.getByRole("textbox", { name: "Shared" }));
  fireEvent.change(source, { target: { value: "Edited while blocked.\n" } });
  await waitFor(() => expect(tab.container.querySelector('[data-slot="status-dot"]')).toBeTruthy());
  await tab.findByRole("button", { name: "+ New rule" });
  const rulesFetches = () => fake.calls.filter((c) => c.method === "rules").length;
  const fetchedBefore = rulesFetches();
  fireEvent.click(slot.getByRole("button", { name: "Save" }));

  const notice = (await slot.findByText("Not saved: read-only.")).closest('[role="alert"]');
  // The reason is the banner's to give; the notice stays short.
  expect(notice?.textContent).toBe("Not saved: read-only.");
  await waitFor(() => expect(tab.container.querySelector('[data-slot="status-dot"]')).toBeNull());
  expect(sourceTextbox(slot.getByRole("textbox", { name: "Shared" }))).toHaveProperty(
    "value",
    "Shared text.\n",
  );
  expect(slot.getByRole("button", { name: "Save" }).textContent).toBe("Save");
  // Rules share the block, so their views refetch too.
  await waitFor(() => expect(rulesFetches()).toBeGreaterThan(fetchedBefore));
  slot.unmount();
  tab.unmount();
});

test("a restore refused as read-only says so briefly beside the row", async () => {
  const tab = await sidebar("global", refusingServer().fake);
  const deleted = await tab.findByRole("region", { name: "Recently deleted" });
  fireEvent.click(within(deleted).getByRole("button", { name: "Restore" }));
  await within(deleted).findByText("Not saved: read-only.");
  expect(within(deleted).queryByText(/awaits restore/)).toBeNull();
  tab.unmount();
});

test("a doc save refusal keeps focus on its notice until the block clears, then goes", async () => {
  const { fake, clear } = refusingServer();
  const slot = await page("global/docs/doc_shared", fake);
  await slot.findByText("instructions/doc_shared.md");
  const source = sourceTextbox(slot.getByRole("textbox", { name: "Shared" }));
  fireEvent.change(source, { target: { value: "Edited while blocked.\n" } });
  fireEvent.click(slot.getByRole("button", { name: "Save" }));

  const notice = (await slot.findByText("Not saved: read-only.")).closest('[role="alert"]');
  expect(document.activeElement).toBe(notice);
  // The listing refetched after the refusal carries the block; the notice stays.
  await slot.findByText("Read-only: edits, publishing, and mirror sync are blocked");
  expect(slot.getByText("Not saved: read-only.")).toBeTruthy();
  expect(document.activeElement).toBe(notice);

  await clear();
  await waitFor(() => expect(slot.queryByText("Not saved: read-only.")).toBeNull());
  const text = slot.getByRole("textbox", { name: "Shared" });
  expect(text).toHaveProperty("readOnly", false);
  // Focus goes back to the text, not to <body>.
  expect(document.activeElement).toBe(text);
  slot.unmount();
});

test("a forbidden refusal that is not read-only keeps the doc edit and shows its message", async () => {
  const fake = server({
    changeCatalog: () => {
      throw new experimental_PluginRpcRefusal({ code: "forbidden", message: "Not allowed here." });
    },
  });
  const slot = await page("global/docs/doc_shared", fake);
  await slot.findByText("instructions/doc_shared.md");
  const source = sourceTextbox(slot.getByRole("textbox", { name: "Shared" }));
  fireEvent.change(source, { target: { value: "Kept.\n" } });
  fireEvent.click(slot.getByRole("button", { name: "Save" }));
  await slot.findByText("Not allowed here.");
  expect(slot.queryByText("Not saved: read-only.")).toBeNull();
  expect(sourceTextbox(slot.getByRole("textbox", { name: "Shared" }))).toHaveProperty(
    "value",
    "Kept.\n",
  );
  slot.unmount();
});

test("a restore refusal is framed, takes focus, and clears with the block", async () => {
  const { fake, clear, raise } = refusingServer();
  const tab = await sidebar("global", fake);
  const deleted = await tab.findByRole("region", { name: "Recently deleted" });
  fireEvent.click(within(deleted).getByRole("button", { name: "Restore" }));

  const notice = (await within(deleted).findByText("Not saved: read-only.")).closest(
    '[role="alert"]',
  );
  expect(document.activeElement).toBe(notice);
  await waitFor(() =>
    expect(within(deleted).getByRole("button", { name: "Restore" })).toHaveProperty(
      "disabled",
      true,
    ),
  );
  expect(within(deleted).getByText("Not saved: read-only.")).toBeTruthy();

  await clear();
  await waitFor(() => expect(within(deleted).queryByText("Not saved: read-only.")).toBeNull());
  const restore = within(deleted).getByRole("button", { name: "Restore" });
  expect(restore).toHaveProperty("disabled", false);
  expect(document.activeElement).toBe(restore);
  // A later block refuses nothing new, so the cleared notice stays gone.
  await raise();
  await waitFor(() =>
    expect(within(deleted).getByRole("button", { name: "Restore" })).toHaveProperty(
      "disabled",
      true,
    ),
  );
  expect(within(deleted).queryByText("Not saved: read-only.")).toBeNull();
  tab.unmount();
});

test("a refused Remove for good gives focus back to it once the block clears", async () => {
  const { fake, clear } = refusingServer();
  const tab = await sidebar("global", fake);
  const deleted = await tab.findByRole("region", { name: "Recently deleted" });
  fireEvent.click(within(deleted).getByRole("button", { name: "Remove" }));
  fireEvent.click(within(deleted).getByRole("button", { name: "Remove for good" }));
  const notice = (await within(deleted).findByText("Not saved: read-only.")).closest(
    '[role="alert"]',
  );
  expect(document.activeElement).toBe(notice);
  await clear();
  await waitFor(() => expect(within(deleted).queryByText("Not saved: read-only.")).toBeNull());
  const forget = within(deleted).getByRole("button", { name: "Remove for good" });
  expect(forget).toHaveProperty("disabled", false);
  expect(document.activeElement).toBe(forget);
  tab.unmount();
});

test("a refused new doc keeps its form and notice, and focus, until the block clears", async () => {
  const { fake, clear } = refusingServer();
  const tab = await sidebar("global", fake);
  fireEvent.click(await tab.findByRole("button", { name: "+ New doc" }));
  fireEvent.change(tab.getByRole("textbox", { name: "Doc name" }), { target: { value: "Mine" } });
  fireEvent.click(tab.getByRole("button", { name: "Create" }));
  const notice = (await tab.findByText("Not saved: read-only.")).closest('[role="alert"]');
  expect(document.activeElement).toBe(notice);
  // The listing refetched after the refusal is read-only; the form and its notice stay.
  await waitFor(() =>
    expect(tab.getByRole("button", { name: "Create" })).toHaveProperty("disabled", true),
  );
  expect(tab.getByText("Not saved: read-only.")).toBeTruthy();
  expect(document.activeElement).toBe(notice);

  await clear();
  await waitFor(() => expect(tab.queryByText("Not saved: read-only.")).toBeNull());
  const name = tab.getByRole("textbox", { name: "Doc name" });
  expect(name).toHaveProperty("value", "Mine");
  expect(document.activeElement).toBe(name);
  tab.unmount();
});

/**
 * A server that refuses edits, and whose listing fetches fail from the refusal until
 * `recover()`, so the refusal shows before any listing fetched after it. `block` is what the
 * listing reports once it recovers.
 */
function failingRefusalServer(block: { blocked?: string; readOnly?: boolean }) {
  let failing = false;
  let current: typeof block = {};
  const fake = server({
    catalog: () => {
      if (failing) throw new Error("offline");
      return listing(current);
    },
    changeCatalog: () => {
      failing = true;
      current = block;
      return refuseEdits();
    },
  });
  return {
    fake,
    /** Lets the listing load again, later than the refusal, and refetches it. */
    recover: async () => {
      await new Promise((r) => setTimeout(r, 5));
      failing = false;
      await queryClient.invalidateQueries({ queryKey: ["catalog"] });
    },
  };
}

test("a new doc refusal clears once a later listing is not read-only, though none was", async () => {
  // The block lifted before a listing fetch succeeded, so no listing is read-only.
  const { fake, recover } = failingRefusalServer({});
  const tab = await sidebar("global", fake);
  fireEvent.click(await tab.findByRole("button", { name: "+ New doc" }));
  fireEvent.change(tab.getByRole("textbox", { name: "Doc name" }), { target: { value: "Mine" } });
  fireEvent.click(tab.getByRole("button", { name: "Create" }));
  // Shown once the refetch after the refusal fails, retry included.
  const notice = (
    await tab.findByText("Not saved: read-only.", undefined, { timeout: 3000 })
  ).closest('[role="alert"]');
  expect(document.activeElement).toBe(notice);

  await recover();
  await waitFor(() => expect(tab.queryByText("Not saved: read-only.")).toBeNull());
  expect(tab.getByRole("button", { name: "Create" })).toHaveProperty("disabled", false);
  const name = tab.getByRole("textbox", { name: "Doc name" });
  expect(name).toHaveProperty("value", "Mine");
  expect(document.activeElement).toBe(name);
  tab.unmount();
});

test("a new doc refusal is gone once the listing after it is not read-only", async () => {
  // The block lifted before the listing refetched after the refusal; no listing is read-only.
  const fake = server({ catalog: () => listing({}), changeCatalog: refuseEdits });
  const tab = await sidebar("global", fake);
  fireEvent.click(await tab.findByRole("button", { name: "+ New doc" }));
  fireEvent.change(tab.getByRole("textbox", { name: "Doc name" }), { target: { value: "Mine" } });
  fireEvent.click(tab.getByRole("button", { name: "Create" }));
  await waitFor(() => expect(changes(fake.calls)).toHaveLength(1));
  await waitFor(() =>
    expect(tab.getByRole("button", { name: "Create" }).textContent).toBe("Create"),
  );
  await new Promise((r) => setTimeout(r, 5));
  await queryClient.invalidateQueries({ queryKey: ["catalog"] });
  await waitFor(() => expect(tab.queryByText("Not saved: read-only.")).toBeNull());
  expect(tab.getByRole("button", { name: "Create" })).toHaveProperty("disabled", false);
  expect(tab.getByRole("textbox", { name: "Doc name" })).toHaveProperty("value", "Mine");
  tab.unmount();
});

test("a sidebar refusal notice scrolls into view again once the read-only block lands above it", async () => {
  const scrolled: Element[] = [];
  const original = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
    scrolled.push(this);
  };
  const reason = "source/ awaits restore from a backup. Reload to retry.";
  const refuse = {
    "+ New skill": async (tab: Awaited<ReturnType<typeof sidebar>>) => {
      fireEvent.click(await tab.findByRole("button", { name: "+ New skill" }));
      fireEvent.change(tab.getByRole("textbox", { name: "Skill name" }), {
        target: { value: "mine" },
      });
      fireEvent.click(tab.getByRole("button", { name: "Create" }));
      return () => tab.getByRole("button", { name: "Create" });
    },
    Restore: async (tab: Awaited<ReturnType<typeof sidebar>>) => {
      const deleted = await tab.findByRole("region", { name: "Recently deleted" });
      fireEvent.click(within(deleted).getByRole("button", { name: "Restore" }));
      return () => within(deleted).getByRole("button", { name: "Restore" });
    },
  };
  try {
    for (const [action, run] of Object.entries(refuse)) {
      queryClient.clear();
      const { fake, recover } = failingRefusalServer({ blocked: reason, readOnly: true });
      const tab = await sidebar("global", fake);
      const control = await run(tab);
      const notice = (
        await tab.findByText("Not saved: read-only.", undefined, { timeout: 3000 })
      ).closest('[role="alert"]');
      expect(document.activeElement).toBe(notice);
      expect(
        scrolled.filter((el) => el === notice),
        action,
      ).toHaveLength(1);

      // The read-only listing lands later, and its block lines push the notice down.
      await recover();
      await waitFor(() => expect(control()).toHaveProperty("disabled", true));
      await tab.findByText("Read-only: edits, publishing, and mirror sync are blocked");
      expect(
        scrolled.filter((el) => el === notice),
        action,
      ).toHaveLength(2);
      expect(document.activeElement).toBe(notice);
      tab.unmount();
    }
  } finally {
    HTMLElement.prototype.scrollIntoView = original;
  }
});

test("a refusal notice that lost focus is not scrolled back when the read-only block lands", async () => {
  const scrolled: Element[] = [];
  const original = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
    scrolled.push(this);
  };
  try {
    const { fake, recover } = failingRefusalServer({ blocked: "Blocked.", readOnly: true });
    const tab = await sidebar("global", fake);
    fireEvent.click(await tab.findByRole("button", { name: "+ New doc" }));
    fireEvent.change(tab.getByRole("textbox", { name: "Doc name" }), { target: { value: "M" } });
    fireEvent.click(tab.getByRole("button", { name: "Create" }));
    const notice = (
      await tab.findByText("Not saved: read-only.", undefined, { timeout: 3000 })
    ).closest('[role="alert"]');
    // The user has moved on, so the list stays where they scrolled it.
    const filter = tab.getByRole("searchbox", { name: "Filter the catalog" });
    filter.focus();
    await recover();
    await waitFor(() =>
      expect(tab.getByRole("button", { name: "Create" })).toHaveProperty("disabled", true),
    );
    expect(scrolled.filter((el) => el === notice)).toHaveLength(1);
    expect(document.activeElement).toBe(filter);
    tab.unmount();
  } finally {
    HTMLElement.prototype.scrollIntoView = original;
  }
});

test("a refused SKILL.md save gives focus back to its body, not its frontmatter", async () => {
  const { fake, clear } = refusingServer();
  const slot = await page("global/skills/dev/SKILL.md", fake);
  const body = await slot.findByRole("textbox", { name: "SKILL.md" });
  fireEvent.change(sourceTextbox(body), { target: { value: "---\nname: dev\n---\nEdited\n" } });
  fireEvent.click(slot.getByRole("button", { name: "Save" }));
  const notice = (await slot.findByText("Not saved: read-only.")).closest('[role="alert"]');
  expect(document.activeElement).toBe(notice);
  await clear();
  await waitFor(() => expect(slot.queryByText("Not saved: read-only.")).toBeNull());
  const focused = document.activeElement as HTMLElement | null;
  expect(focused?.getAttribute("aria-label")).not.toBe("Frontmatter");
  expect(focused?.closest(".bb-markdown-editor")).toBeTruthy();
  slot.unmount();
});

test("a refused save of a plain-text skill file gives focus back to its text", async () => {
  const { fake, clear } = refusingServer();
  const slot = await page("global/skills/dev/scripts/run.sh", fake);
  const text = await slot.findByRole("textbox", { name: "scripts/run.sh" });
  expect(text.tagName).toBe("TEXTAREA");
  fireEvent.change(text, { target: { value: "#!/bin/sh\necho edited\n" } });
  fireEvent.click(slot.getByRole("button", { name: "Save" }));
  const notice = (await slot.findByText("Not saved: read-only.")).closest('[role="alert"]');
  expect(document.activeElement).toBe(notice);
  await clear();
  await waitFor(() => expect(slot.queryByText("Not saved: read-only.")).toBeNull());
  // The textarea itself, not the On switch the editor falls back to without a text editor.
  expect(document.activeElement).toBe(slot.getByRole("textbox", { name: "scripts/run.sh" }));
  slot.unmount();
});

test("a refused change to a binary file gives focus back to its On switch", async () => {
  const { fake, clear } = refusingServer();
  const slot = await page("global/skills/dev/logo.png", fake);
  fireEvent.click(await slot.findByRole("switch", { name: "dev on" }));
  const notice = (await slot.findByText("Not saved: read-only.")).closest('[role="alert"]');
  expect(document.activeElement).toBe(notice);
  await clear();
  await waitFor(() => expect(slot.queryByText("Not saved: read-only.")).toBeNull());
  expect(document.activeElement).toBe(slot.getByRole("switch", { name: "dev on" }));
  slot.unmount();
});

test("a refetch with unchanged data re-renders nothing in the sidebar, editor, or rules page", async () => {
  const commits: string[] = [];
  const Sidebar = (await panel()).experimental_sidebar as ComponentType<PluginNavPanelProps>;
  const Page = (await panel()).component as ComponentType<PluginNavPanelProps>;
  const profiled =
    (id: string, Inner: ComponentType<PluginNavPanelProps>) => (props: PluginNavPanelProps) => (
      <Profiler id={id} onRender={() => commits.push(id)}>
        <Inner {...props} />
      </Profiler>
    );
  const fake = server();
  const tab = renderSlot(
    { component: profiled("sidebar", Sidebar) },
    { subPath: "global/docs/doc_shared" },
    { rpc: fake.rpc as never },
  );
  const slot = renderSlot(
    { component: profiled("page", Page) },
    { subPath: "global/docs/doc_shared" },
    { rpc: fake.rpc as never },
  );
  const rulesPage = renderSlot(
    { component: profiled("rules", Page) },
    { subPath: "global/rules" },
    { rpc: fake.rpc as never },
  );
  await tab.findByRole("button", { name: "+ New rule" });
  await slot.findByText("instructions/doc_shared.md");
  await rulesPage.findByRole("button", { name: "Add rule" });
  await new Promise((r) => setTimeout(r, 50));
  const fetched = () => fake.calls.filter((c) => c.method === "catalog" || c.method === "rules");
  const before = fetched().length;
  commits.length = 0;

  await queryClient.invalidateQueries({ queryKey: ["catalog"] });
  await queryClient.invalidateQueries({ queryKey: ["rules"] });
  await new Promise((r) => setTimeout(r, 50));
  expect(fetched().length).toBeGreaterThan(before);
  expect(commits).toEqual([]);
  tab.unmount();
  slot.unmount();
  rulesPage.unmount();
});

// With only the sidebar open nothing remounts, so the sidebar's own fetch must lift a rules
// refusal: after the refetch that follows it fails, an unchanged state keeps its identity.
test("a rules refusal in the sidebar lifts on a later unchanged fetch after a failed one", async () => {
  const reason = "source/ awaits restore from a backup. Reload to retry.";
  const state: {
    revision: number;
    rules: typeof storedRules;
    blocked?: string;
    readOnly?: boolean;
  } = { revision: 3_000_000, rules: storedRules };
  let failing = false;
  let failed = 0;
  const fake = server({
    rules: () => {
      if (!failing) return { ...state };
      failed += 1;
      throw new Error("offline");
    },
    saveRules: () => {
      Object.assign(state, { blocked: reason, readOnly: true });
      throw new experimental_PluginRpcRefusal(readOnlyRefusal(reason));
    },
  });
  const tab = await sidebar("global", fake);
  const addRule = () => tab.getByRole("button", { name: "+ New rule" });
  await tab.findByRole("button", { name: "+ New rule" });
  failing = true;
  fireEvent.click(addRule());
  await waitFor(() => expect(addRule()).toHaveProperty("disabled", true), { timeout: 3000 });
  // The refetch after the refusal fails, retry included, leaving the state from before it.
  await waitFor(() => expect(queryClient.getQueryState(["rules"])?.status).toBe("error"), {
    timeout: 5000,
  });
  expect(failed).toBeGreaterThan(0);
  expect(addRule()).toHaveProperty("disabled", true);

  failing = false;
  delete state.blocked;
  delete state.readOnly;
  await queryClient.invalidateQueries({ queryKey: ["rules"] });
  await waitFor(() => expect(addRule()).toHaveProperty("disabled", false));
  tab.unmount();
});

test("live sourceChanged refreshes an unmodified open editor and flags a pre-save conflict on unsaved drafts", async () => {
  let rev = 3;
  const fake = server({
    catalog: () => listing({ revision: rev }),
  });
  const slot = await page("global/skills/dev/scripts/run.sh", fake);
  const editor = await slot.findByRole("textbox", { name: "scripts/run.sh" });
  expect(editor).toHaveProperty("value", "#!/bin/sh\necho hi\n");

  // External disk edit while unmodified -> live refresh via sourceChanged.
  rev = 4;
  fake.files["dev/scripts/run.sh"] = { content: "#!/bin/sh\necho live\n", sha256: sha("6") };
  await slot.emitRealtime("sourceChanged", { revision: 4, rulesRevision: 0 });
  await waitFor(() =>
    expect(slot.getByRole("textbox", { name: "scripts/run.sh" })).toHaveProperty(
      "value",
      "#!/bin/sh\necho live\n",
    ),
  );

  // Type an unsaved draft, then another disk edit lands -> pre-save conflict banner appears without clicking Save.
  fireEvent.change(slot.getByRole("textbox", { name: "scripts/run.sh" }), {
    target: { value: "#!/bin/sh\necho local-draft\n" },
  });
  rev = 5;
  fake.files["dev/scripts/run.sh"] = { content: "#!/bin/sh\necho external\n", sha256: sha("7") };
  await slot.emitRealtime("sourceChanged", { revision: 5, rulesRevision: 0 });
  await slot.findByText("This file changed on disk after you started editing.");
  expect(slot.getByRole("textbox", { name: "scripts/run.sh" })).toHaveProperty(
    "value",
    "#!/bin/sh\necho local-draft\n",
  );
  slot.unmount();
});

test("toggling or renaming a doc with an unsaved draft does not trigger a false disk-conflict banner", async () => {
  const fake = server({
    changeCatalog: (input: { op: string }) => ({
      outcome: "saved",
      revision: 4,
      sha256: input.op === "setDocEnabled" ? sha("e") : sha("r"),
      warnings: [],
      published,
    }),
  });
  const slot = await page("global/docs/doc_shared", fake);
  try {
    await slot.findByRole("heading", { name: "Shared" });
    fireEvent.click(slot.getByRole("radio", { name: "Markdown source" }));
    fireEvent.change(slot.getByRole("textbox", { name: "Shared" }), {
      target: { value: "Unsaved body edit.\n" },
    });

    // Update mock file sha to simulate frontmatter change on disk when toggled.
    fake.files["doc_shared"] = { content: "Shared text.\n", sha256: sha("e") };
    fireEvent.click(slot.getByRole("switch", { name: "Shared on" }));
    await slot.findByText("Turned off. Agents get it in their next session.");
    expect(slot.queryByText(/changed on disk after you started editing/)).toBeNull();
    expect(slot.getByRole("button", { name: "Save" })).toHaveProperty("disabled", false);
  } finally {
    slot.unmount();
  }
});

test("deleting a drafted skill file on disk shows only the deleted-on-disk conflict notice, not New file or new badge", async () => {
  let rev = 3;
  let skills = listing().skills;
  const fake = server({
    catalog: () => listing({ revision: rev, skills }),
  });
  const slot = await page("global/skills/dev/scripts/run.sh", fake);
  const tab = await sidebar("global/skills/dev/scripts/run.sh", fake);
  const editor = await slot.findByRole("textbox", { name: "scripts/run.sh" });
  fireEvent.change(editor, { target: { value: "#!/bin/sh\necho draft\n" } });

  // Simulate file deleted on disk.
  rev = 4;
  delete fake.files["dev/scripts/run.sh"];
  skills = [
    {
      ...skills[0]!,
      files: skills[0]!.files.filter((f) => f.path !== "scripts/run.sh"),
    },
    ...skills.slice(1),
  ];
  await slot.emitRealtime("sourceChanged", { revision: 4, rulesRevision: 0 });

  await slot.findByText("This file was deleted on disk after you started editing.");
  expect(slot.queryByText(/New file\. Save to add it/)).toBeNull();
  expect(slot.queryByRole("button", { name: "Discard new file" })).toBeNull();
  const devGroup = tab.container.querySelector('[data-skill="dev"]')!;
  await waitFor(() => expect(devGroup.textContent).not.toContain("new"));
  slot.unmount();
  tab.unmount();
});

test("sourceChanged is deduplicated when page and sidebar are mounted together and ignores unchanged slices", async () => {
  let rev = 3;
  const fake = server({
    catalog: () => listing({ revision: rev }),
  });
  const slot = await page("global", fake);
  const tab = await sidebar("global", fake);
  await slot.findByText("Instructions and skills for every agent");

  const catalogCallsBefore = fake.calls.filter((c) => c.method === "catalog").length;
  // Rules-only change should not invalidate catalog!
  await slot.emitRealtime("sourceChanged", { revision: 3, rulesRevision: 1000001 });
  await tab.emitRealtime("sourceChanged", { revision: 3, rulesRevision: 1000001 });
  expect(fake.calls.filter((c) => c.method === "catalog").length).toBe(catalogCallsBefore);

  // Catalog revision bump emitted on both slots triggers only 1 catalog refetch.
  rev = 4;
  await slot.emitRealtime("sourceChanged", { revision: 4, rulesRevision: 1000001 });
  await tab.emitRealtime("sourceChanged", { revision: 4, rulesRevision: 1000001 });
  await waitFor(() =>
    expect(fake.calls.filter((c) => c.method === "catalog").length).toBe(catalogCallsBefore + 1),
  );
  slot.unmount();
  tab.unmount();
});

/** The markdown source textarea behind a rich editor's textbox. */
function sourceTextbox(element: HTMLElement): HTMLElement {
  if (!element.matches(".tiptap")) return element;
  const wrapper = element.closest(".bb-markdown-editor");
  const button = [...(wrapper?.querySelectorAll("button") ?? [])].find(
    (candidate) => candidate.textContent === "Markdown source",
  );
  if (!button) throw new Error("Markdown editor has no source control");
  fireEvent.click(button);
  const source = wrapper?.querySelector<HTMLElement>("textarea[data-markdown-source]");
  if (!source) throw new Error("Source mode did not open");
  return source;
}

import { createElement, useState } from "react";
import type { ReadyOverview } from "./host-picker.tsx";
import { afterEach, test } from "vite-plus/test";
import assert from "node:assert/strict";
import { installDom } from "@bb-plugins/testing";
import { CompactViewportOverrideProvider } from "@bb-plugins/ui/hooks/use-compact-viewport";
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import type { ComponentType } from "react";

// The DOM must exist BEFORE the SDK's render harness is evaluated,
// so the import is dynamic and comes after installDom().
installDom();
// Radix's dismissable layer dispatches a global CustomEvent, which jsdom accepts only from its own window.
globalThis.CustomEvent = window.CustomEvent;
// jsdom has no layout, so the Select's scroll to its picked option is a no-op.
window.HTMLElement.prototype.scrollIntoView = () => {};
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { fireEvent, waitFor } = await import("@testing-library/react");
const { queryClient } = await import("./query.ts");

afterEach(() => queryClient.clear());

type CapturedApp = Awaited<ReturnType<typeof loadPluginApp>>;

/** The left sidebar bb shows beside the Dotfiles page, ready for `renderSlot`. */
function sidebar(captured: CapturedApp) {
  const component = captured.navPanels[0]?.experimental_sidebar;
  assert.ok(component, "the Dotfiles page registers a sidebar");
  return { component: component as ComponentType<PluginNavPanelProps> };
}

/** Render the sidebar with one section picked, as a reader clicking its switcher would. */
function renderSection(
  captured: CapturedApp,
  section: "Files" | "Workflows" | "Tasks",
  props: PluginNavPanelProps,
  options: Parameters<typeof renderSlot>[2],
) {
  const slot = renderSlot(sidebar(captured), props, options);
  // Radix tabs activate on mouse down, as a pointer press does.
  fireEvent.mouseDown(slot.getByRole("tab", { name: section }));
  return slot;
}

const names: Record<string, string> = {
  host_server: "linux-builder",
  host_mac: "Local Mac",
};

/** A server whose panel machine starts as `selected` and moves when the picker stores another. */
function server(selected: string, connected = true) {
  let current = selected;
  return {
    hosts: async () => ({
      selectedHostId: current,
      hosts: Object.entries(names).map(([id, name]) => ({ id, name, connected })),
    }),
    selectHost: async (input: unknown) => {
      current = (input as { hostId: string }).hostId;
      return { selectedHostId: current };
    },
    overview: async (input: unknown) => {
      const { hostId } = input as { hostId?: string };
      const host = { id: hostId ?? "host_server", name: names[hostId ?? "host_server"] ?? "?" };
      if (!connected) return { state: "offline" as const, host };
      return {
        state: "ready" as const,
        host,
        repoPath:
          hostId === "host_mac" ? "/Users/example/git/dotfiles" : "/home/codex/git/dotfiles",
        branch: "main",
        groups: [],
        gitEntries: [],
      };
    },
  };
}

test("the sidebar remembers the picked section", async () => {
  const captured = await loadPluginApp(() => import("./app.tsx"));
  window.localStorage.clear();
  const first = renderSection(captured, "Tasks", { subPath: "" }, { rpc: server("host_mac") });
  assert.equal(first.getByRole("tab", { name: "Tasks" }).getAttribute("aria-selected"), "true");
  first.unmount();

  const again = renderSlot(sidebar(captured), { subPath: "" }, { rpc: server("host_mac") });
  assert.equal(again.getByRole("tab", { name: "Tasks" }).getAttribute("aria-selected"), "true");
  assert.equal(again.getByRole("tab", { name: "Files" }).getAttribute("aria-selected"), "false");
  again.unmount();
  window.localStorage.clear();
});

test("the Files section reads the picked machine and names it beside the repo path", async () => {
  const captured = await loadPluginApp(() => import("./app.tsx"));
  const slot = renderSection(captured, "Files", { subPath: "" }, { rpc: server("host_mac") });

  await slot.findByText("/Users/example/git/dotfiles");
  const picker = slot.getByRole("combobox", { name: "Machine" });
  assert.equal(picker.textContent, "Local Mac");
  assert.deepEqual(
    slot.rpcCalls.filter((call) => call.method === "overview").map((call) => call.input),
    [{ hostId: "host_mac" }],
  );
  slot.unmount();
});

test("picking another machine stores it and reloads the file list from there", async () => {
  const captured = await loadPluginApp(() => import("./app.tsx"));
  const slot = renderSection(captured, "Files", { subPath: "" }, { rpc: server("host_server") });
  await slot.findByText("/home/codex/git/dotfiles");

  fireEvent.keyDown(slot.getByRole("combobox", { name: "Machine" }), { key: "Enter" });
  fireEvent.click(await slot.findByRole("option", { name: "Local Mac" }));

  await slot.findByText("/Users/example/git/dotfiles");
  assert.deepEqual(
    slot.rpcCalls.filter((call) => call.method === "selectHost").map((call) => call.input),
    [{ hostId: "host_mac" }],
  );
  slot.unmount();
});

test("an offline machine is named instead of showing an empty file list", async () => {
  const captured = await loadPluginApp(() => import("./app.tsx"));
  const slot = renderSection(
    captured,
    "Files",
    { subPath: "" },
    { rpc: server("host_mac", false) },
  );

  await slot.findByText("Local Mac is not connected.");
  slot.unmount();
});

test("a machine without a repository is named instead of drawing a branch", async () => {
  const captured = await loadPluginApp(() => import("./app.tsx"));
  const rpc = {
    ...server("host_mac"),
    overview: async () => ({
      state: "noRepository" as const,
      host: { id: "host_mac", name: "Local Mac" },
      repoPath: "/Users/example/git/dotfiles",
    }),
  };

  const files = renderSection(captured, "Files", { subPath: "" }, { rpc });
  await files.findByText("No dotfiles repository at /Users/example/git/dotfiles.");
  assert.equal(files.queryByText("clean"), null);
  assert.equal(files.queryByText("missing"), null);
  files.unmount();

  const panel = captured.navPanels[0];
  assert.ok(panel?.headerContent, "the page registers a status badge");
  const badge = renderSlot(
    { component: panel.headerContent as ComponentType<PluginNavPanelProps> },
    { subPath: "" },
    { rpc },
  );
  await badge.findByText("Local Mac · no repository");
  badge.unmount();
});

test("the page prompts for a selection at the panel root", async () => {
  const captured = await loadPluginApp(() => import("./app.tsx"));
  const panel = captured.navPanels[0];
  assert.ok(panel, "app.tsx registers one nav panel");
  const slot = renderSlot(panel, { subPath: "" }, { rpc: server("host_server") });
  await slot.findByText("Select a file in the sidebar's Files section to edit it here.");
  slot.unmount();
});

for (const connected of [true, false]) {
  test(`the phone page keeps the focused machine picker while a host loads and goes ${connected ? "online" : "offline"}`, async () => {
    const captured = await loadPluginApp(() => import("./app.tsx"));
    const page = captured.navPanels[0]!.component as ComponentType<PluginNavPanelProps>;
    const backend = server("host_mac", connected);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    window.localStorage.clear();
    const slot = renderSlot(
      {
        component: (props: PluginNavPanelProps) => {
          const viewport = { isCompactViewport: true, children: createElement(page, props) };
          return createElement(CompactViewportOverrideProvider, viewport);
        },
      },
      { subPath: "" },
      {
        rpc: {
          ...backend,
          overview: async (input: unknown) => {
            await gate;
            return backend.overview(input);
          },
        },
      },
    );
    try {
      const picker = await slot.findByRole("combobox", { name: "Machine" });
      picker.focus();
      assert.ok(slot.getByLabelText("Loading branch"));
      finish();
      await slot.findByText(connected ? "main" : "Branch unavailable");
      assert.equal(slot.getByRole("combobox", { name: "Machine" }), picker);
      assert.equal(document.activeElement, picker);
    } finally {
      finish();
      slot.unmount();
    }
  });
}

test("workflows open here on the picked machine and stay out of Files, and the repository's AGENTS.md opens in Agent Instructions", async () => {
  const captured = await loadPluginApp(() => import("./app.tsx"));
  const workflowPath =
    ".dotfiles/.agents/plugins/scott-engineering/skills/dev/playbooks/feature.md";
  const backend = server("host_mac");
  const rpc = {
    ...backend,
    overview: async (input: unknown) => ({
      ...(await backend.overview(input)),
      groups: [
        {
          id: "agents",
          title: "Agent config",
          files: [
            { path: ".dotfiles/mcp.json", title: "MCP servers", exists: true, dirty: false },
            { path: "AGENTS.md", title: "Repository", exists: true, dirty: false },
          ],
        },
        {
          id: "workflows",
          title: "Engineering workflows",
          files: [{ path: workflowPath, title: "Feature", exists: true, dirty: true }],
        },
      ],
    }),
  };
  const workflows = renderSection(captured, "Workflows", { subPath: "" }, { rpc });
  await workflows.findByText(/After saving, run Refresh/);
  await workflows.findByRole("button", { name: /^Feature/ });
  assert.equal(workflows.queryByRole("button", { name: "MCP servers" }), null);
  assert.deepEqual(workflows.rpcCalls.find((call) => call.method === "overview")?.input, {
    hostId: "host_mac",
  });
  workflows.unmount();

  const files = renderSection(captured, "Files", { subPath: "" }, { rpc });
  await files.findByRole("button", { name: "MCP servers" });
  assert.equal(files.queryByRole("button", { name: /^Feature/ }), null);
  const own = files.getByRole("link", { name: /^Repository/ });
  assert.match(own.getAttribute("href") ?? "", /\/projects\/at\/host_mac\/.+\/AGENTS\.md$/);
  files.unmount();
});

test("the refresh action targets the machine selected in Dotfiles", async () => {
  const captured = await loadPluginApp(() => import("./app.tsx"));
  const slot = renderSection(
    captured,
    "Tasks",
    { subPath: "" },
    {
      rpc: {
        ...server("host_mac"),
        runTask: async () => ({ exitCode: 0, output: "Copies match sources" }),
      },
    },
  );
  await slot.findByText("Runs on Local Mac");
  fireEvent.click(slot.getByRole("button", { name: "Refresh agent skills" }));
  await slot.findByText("Copies match sources");
  assert.deepEqual(slot.rpcCalls.find((call) => call.method === "runTask")?.input, {
    hostId: "host_mac",
    task: "install:agent-plugins",
  });
  slot.unmount();
});

test("a failed refresh keeps the loaded page and says it may be out of date", async () => {
  const captured = await loadPluginApp(() => import("./app.tsx"));
  const panel = captured.navPanels[0];
  assert.ok(panel, "app.tsx registers one nav panel");
  const backend = server("host_server");
  let failing = false;
  const rpc = {
    ...backend,
    overview: async (input: unknown) => {
      if (failing) throw new Error("bb server unreachable");
      return backend.overview(input);
    },
  };
  const slot = renderSlot(panel, { subPath: "" }, { rpc });
  await slot.findByText("Select a file in the sidebar's Files section to edit it here.");

  failing = true;
  await queryClient.refetchQueries().catch(() => {});
  await slot.findByText(/Couldn't refresh: bb server unreachable/);
  // The content stays; only the banner reports the failure.
  slot.getByText("Select a file in the sidebar's Files section to edit it here.");
  assert.equal(slot.queryByText("Failed to load dotfiles"), null);
  slot.unmount();
});

test("a machine that drops offline keeps its last state, labelled offline", async () => {
  const captured = await loadPluginApp(() => import("./app.tsx"));
  const panel = captured.navPanels[0];
  assert.ok(panel, "app.tsx registers one nav panel");
  const backend = server("host_server");
  let offline = false;
  const rpc = {
    ...backend,
    overview: async (input: unknown) => {
      const ready = await backend.overview(input);
      return offline ? { state: "offline" as const, host: ready.host } : ready;
    },
  };
  const slot = renderSlot(panel, { subPath: "" }, { rpc });
  await slot.findByText("Select a file in the sidebar's Files section to edit it here.");

  offline = true;
  await queryClient.refetchQueries();
  await slot.findByText(/linux-builder is not connected\. Showing its last known state/);
  slot.getByText("Select a file in the sidebar's Files section to edit it here.");
  slot.unmount();
});

test("a failed git status reads as unavailable, not clean", async () => {
  const captured = await loadPluginApp(() => import("./app.tsx"));
  const backend = server("host_server");
  const rpc = {
    ...backend,
    overview: async (input: unknown) => ({ ...(await backend.overview(input)), branch: null }),
  };
  const files = renderSection(captured, "Files", { subPath: "" }, { rpc });
  await files.findByText("git unavailable");
  assert.equal(files.queryByText("clean"), null);
  files.unmount();
});

test("the dirty badge lists every changed path, including ones without a row", async () => {
  const captured = await loadPluginApp(() => import("./app.tsx"));
  const backend = server("host_server");
  const rpc = {
    ...backend,
    overview: async (input: unknown) => ({
      ...(await backend.overview(input)),
      gitEntries: [
        { status: "M", path: "mise.toml" },
        { status: "??", path: "scratch/notes.txt" },
      ],
    }),
  };
  const files = renderSection(captured, "Files", { subPath: "" }, { rpc });
  const trigger = await files.findByRole("button", { name: /2 uncommitted changes/ });
  fireEvent.click(trigger);
  await files.findByText("scratch/notes.txt");
  files.unmount();
});

for (const compact of [false, true])
  test(`a cancelled dialog hands the focus back to its button${compact ? " on a phone" : ""}`, async () => {
    const page = sidebar(await loadPluginApp(() => import("./app.tsx"))).component;
    const component = (props: PluginNavPanelProps) => {
      const viewport = { isCompactViewport: compact, children: createElement(page, props) };
      return createElement(CompactViewportOverrideProvider, viewport);
    };
    const backend = server("host_mac");
    const files = ["a", "b"].map((name) => ({
      path: `${name}/SKILL.md`,
      title: name,
      exists: true,
      dirty: false,
      removeSkillName: name,
    }));
    const rpc = {
      ...backend,
      overview: async (input: unknown) => ({
        ...(await backend.overview(input)),
        groups: [{ id: "skills", title: "Skills", files }],
      }),
      removeSkill: () => new Promise<never>(() => {}),
    };
    window.localStorage.clear();
    const slot = renderSlot({ component }, { subPath: "" }, { rpc });
    for (const [section, name] of [
      ["Files", "Remove skill a"],
      ["Tasks", "Publish…"],
    ] as const) {
      fireEvent.mouseDown(slot.getByRole("tab", { name: section }));
      const button = await slot.findByRole("button", { name });
      await waitFor(() => assert.equal(button.getAttribute("aria-disabled"), null));
      // As in Safari, the click itself moves no focus.
      fireEvent.click(button);
      await slot.findByRole("dialog");
      fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
      await waitFor(() => assert.equal(slot.queryByRole("dialog"), null));
      await waitFor(() => assert.ok(document.activeElement === button, `${name} has the focus`));
    }

    // The dialog fades out with its buttons in it, so a double click reaches one twice.
    fireEvent.mouseDown(slot.getByRole("tab", { name: "Files" }));
    for (const name of ["a", "b"]) {
      // The second one goes while the first is still on its way.
      fireEvent.click(await slot.findByRole("button", { name: `Remove skill ${name}` }));
      const remove = await slot.findByRole("button", { name: "Remove" });
      fireEvent.click(remove);
      fireEvent.click(remove);
      await waitFor(() => assert.equal(slot.queryByRole("dialog"), null));
    }
    const removals = slot.rpcCalls.filter((call) => call.method === "removeSkill");
    assert.deepEqual(
      removals.map((call) => (call.input as { name: string }).name),
      ["a", "b"],
    );
    slot.unmount();
    window.localStorage.clear();
  });

test("quick task summaries match the server's task definitions", async () => {
  const { quickTaskInfo, quickTasks } = await import("./tasks.ts");
  const { publishTask, taskDefinitions } = await import("../shared/domain.ts");
  for (const task of quickTasks) {
    const expected = task === "publish" ? publishTask.summary : taskDefinitions[task].summary;
    assert.equal(quickTaskInfo[task].summary, expected, task);
  }
});

test("file navigation updates the two selections and leaves other row labels alone", async () => {
  const captured = await loadPluginApp(() => import("./app.tsx"));
  const Sidebar = sidebar(captured).component;
  const backend = server("host_mac");
  const files = ["one", "two", "three"].map((title) => ({
    title,
    path: title + ".toml",
    exists: true,
    dirty: false,
  }));
  const rpc = {
    ...backend,
    overview: async (input: unknown) => ({
      ...(await backend.overview(input)),
      groups: [{ id: "shell", title: "Shell", files }],
    }),
  };
  function Browse() {
    const [subPath, select] = useState("one.toml");
    return createElement(
      "div",
      { onClick: () => select("two.toml") },
      createElement(Sidebar, { subPath }),
    );
  }
  window.localStorage.clear();
  const slot = renderSlot({ component: Browse }, {}, { rpc });
  try {
    const first = await slot.findByRole("button", { name: "one" });
    const second = slot.getByRole("button", { name: "two" });
    assert.equal(first.getAttribute("aria-current"), "page");
    // Count label reads on the actual cache objects after the SDK's JSON round trip.
    const items = queryClient.getQueryData<ReadyOverview>(["overview", { hostId: "host_mac" }])
      ?.groups[0]?.files;
    assert.ok(items);
    const labels: string[] = [];
    for (const item of items) {
      const { title } = item;
      Object.defineProperty(item, "title", {
        get() {
          labels.push(title);
          return title;
        },
      });
    }
    fireEvent.click(second);
    assert.equal(first.getAttribute("aria-current"), null);
    assert.equal(second.getAttribute("aria-current"), "page");
    assert.deepEqual(slot.inspection.navigateCalls, [
      { method: "toPluginPanel", path: "dotfiles", options: { subPath: "two.toml" } },
    ]);
    assert.deepEqual(labels, ["one", "two"]);
  } finally {
    slot.unmount();
  }
});

test("Files folds its groups between visits, keeps a missing file closed and offers a skill's removal", async () => {
  const captured = await loadPluginApp(() => import("./app.tsx"));
  const backend = server("host_mac");
  const rpc = {
    ...backend,
    overview: async (input: unknown) => ({
      ...(await backend.overview(input)),
      groups: [
        {
          id: "shell",
          title: "Shell",
          files: [
            {
              path: "gone.toml",
              title: "Gone",
              note: "Renders into ~/.gone",
              exists: false,
              dirty: false,
            },
          ],
        },
        {
          id: "skills",
          title: "Skills",
          files: [
            {
              path: ".agents/skills/unslop/SKILL.md",
              title: "unslop",
              exists: true,
              dirty: true,
              removeSkillName: "unslop",
            },
          ],
        },
      ],
    }),
  };
  window.localStorage.clear();
  const slot = renderSection(captured, "Files", { subPath: "" }, { rpc });
  const gone = await slot.findByRole("button", { name: "Gone" });
  // Keys and a tooltip still reach it; its note is in words, as a touch screen shows no tooltip.
  assert.equal(gone.getAttribute("aria-disabled"), "true");
  slot.getByText("Renders into ~/.gone");
  slot.getByText("missing");
  fireEvent.click(gone);
  assert.deepEqual(slot.inspection.navigateCalls, []);

  slot.getByRole("img", { name: "uncommitted changes" });
  const remove = slot.getByRole("button", { name: "Remove skill unslop" });
  // As in Safari, the click itself moves no focus.
  fireEvent.click(remove);
  await slot.findByRole("dialog", { name: "Remove skill" });
  fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
  await waitFor(() => assert.ok(document.activeElement === remove, "the focus returns"));
  assert.deepEqual(slot.inspection.navigateCalls, []);

  fireEvent.click(slot.getByRole("button", { name: "Shell" }));
  assert.equal(slot.queryByRole("button", { name: "Gone" }), null);
  slot.unmount();
  const again = renderSlot(sidebar(captured), { subPath: "" }, { rpc });
  await again.findByText("unslop");
  const shell = again.getByRole("button", { name: "Shell" });
  assert.equal(shell.getAttribute("aria-expanded"), "false");
  again.unmount();
  window.localStorage.clear();
});

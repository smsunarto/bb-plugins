// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vite-plus/test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { Rule, Run } from "../lib/types";

afterEach(() => {
  vi.restoreAllMocks();
  // The editor remembers an open section and an unsaved draft across mounts.
  for (const name of ["Close agent settings", "Cancel"]) {
    const button = screen.queryByRole("button", { name });
    if (button) fireEvent.click(button);
  }
  cleanup();
});

type Rpc = Record<string, (input: never) => unknown>;

const held = () => new Promise<never>(() => {});
const nav = async () => (await loadPluginApp(() => import("../app"))).navPanels[0]!;

async function mount(subPath: string, rpc: Rpc, sdk: object = {}) {
  return renderSlot(
    await nav(),
    { subPath },
    {
      rpc: {
        listRules: () => ({ rules: [] }),
        listRuns: () => ({ runs: [] }),
        status: () => ({ ghLogin: "test", ghCheck: "done" }),
        ...rpc,
      },
      sdk: { hosts: { list: held }, projects: { list: held }, ...sdk },
    },
  );
}

const run = {
  id: "run-1",
  ruleName: "quality",
  mode: "live",
  trigger: "opened",
  targetKind: "issue",
  prNumber: 4,
  prTitle: "Fix it",
  status: "commented",
  startedAt: 1,
  threadId: null,
  detail: null,
  commentCount: 2,
} as unknown as Run;

const rule = {
  id: "rule-1",
  name: "Review checkout",
  repo: "example/repo",
  enabled: false,
  mode: "shadow",
  triggers: ["opened"],
  commentKeywords: [],
  conditions: [],
  authorTrust: "anyone",
  requesterTrust: "anyone",
  prompt: "Check correctness.",
  request: {
    projectId: "proj_8f3",
    providerId: "codex",
    model: "saved-model",
    reasoningLevel: "high",
    permissionMode: "auto",
    environment: {
      type: "host",
      hostId: "host-1",
      workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
    },
  },
  dedupe: "once_per_head_sha",
  reviewStrategy: "update",
  visibility: "hidden",
  createdAt: 1,
  updatedAt: 1,
  commentTriggerEnabledAt: null,
  dangerous: false,
} as unknown as Rule;

const project = {
  id: "proj_8f3",
  name: "Orchard",
  kind: "project",
  sources: [{ hostId: "host-1" }],
};

it("holds a row open for each comment a run is known to have", async () => {
  const slot = await mount("activity", {
    listRuns: () => ({ runs: [run] }),
    getRunComments: held,
  });
  fireEvent.click(await slot.findByRole("button", { name: "2 comments" }));
  const label = slot.getByText("Loading comments…");
  expect(label.className).toBe("sr-only");
  expect(label.parentElement?.querySelectorAll(".animate-pulse")).toHaveLength(2);
});

async function openRule(sdk: object) {
  const slot = await mount("", { listRules: () => ({ rules: [rule] }) }, sdk);
  fireEvent.click(await slot.findByText(rule.name));
  const settings = within(await slot.findByLabelText("Agent settings"));
  return settings;
}

it("does not call the model unset while the chosen project's defaults load", async () => {
  let answer!: (defaults: unknown) => void;
  const settings = await openRule({
    hosts: { list: async () => [] },
    projects: {
      list: async () => [project, { ...project, id: "proj_2", name: "Second" }],
      defaultExecutionOptions: () => new Promise((resolve) => (answer = resolve)),
    },
  });
  fireEvent.click(settings.getByRole("button", { name: "Change agent settings" }));
  const trigger = settings.getByRole("combobox", { name: "Project" });
  await waitFor(() => expect(trigger.textContent).toBe("Orchard"));
  fireEvent.keyDown(trigger, { key: "Enter" });
  fireEvent.keyDown(document.querySelector('[role="option"]:last-child')!, { key: "Enter" });
  await settings.findByLabelText("Loading the project's model");
  expect(settings.queryByText("No model chosen.")).toBeNull();
  expect(settings.queryByText(/Not set/)).toBeNull();
  await act(async () => answer({ providerId: "codex", model: "gpt-next" }));
  expect(settings.getByText(/gpt-next/)).toBeTruthy();
});

it("keeps the account on screen when a later check fails, and asks once on opening", async () => {
  let answer: () => unknown = () => ({ ghLogin: null, ghCheck: "pending" });
  const slot = await mount("", { status: () => answer() });
  await slot.findByText(/No rules/);
  expect(slot.rpcCalls.filter((call) => call.method === "status")).toHaveLength(1);
  answer = () => ({ ghLogin: "octocat", ghCheck: "done" });
  await slot.behavior.emitRealtime("gh-checked", {});
  await slot.findByText("gh: octocat");
  for (const failure of [
    () => ({ ghLogin: null, ghCheck: "unreachable" }),
    () => {
      throw new Error("offline");
    },
  ]) {
    answer = failure;
    await slot.behavior.emitRealtime("gh-checked", {});
    await act(async () => {});
    expect(slot.queryByText("gh: octocat")).not.toBeNull();
  }
});

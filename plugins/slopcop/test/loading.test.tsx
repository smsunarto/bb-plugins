// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vite-plus/test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { mountUnanswered } from "@bb-plugins/testing/unanswered";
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
const shimmer = (container: Element) => container.querySelector(".animate-pulse");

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

it.each([
  ["", "main, section, div"],
  ["activity", "main, section, div"],
  ["reviews", "[data-review-inbox]"],
])("claims nothing on /%s before its data arrives", async (subPath, until) => {
  const slot = await mountUnanswered(renderSlot, await nav(), { subPath }, { until });
  await waitFor(() => expect(shimmer(slot.container)).not.toBeNull());
});

it("asks again once connected, in case the gh check ended before the page could hear it", async () => {
  let answer: object = { ghLogin: null, ghCheck: "pending" };
  const slot = await mount("", { status: () => answer });
  await slot.behavior.setRealtimeConnectionState("connecting");
  await slot.findByText("Checking gh…");
  answer = { ghLogin: "octocat", ghCheck: "done" };
  await slot.behavior.setRealtimeConnectionState("connected");
  await slot.findByText("gh: octocat");
});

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

it("holds the project's name and the folder choices open, and retries a failed read in place", async () => {
  const list = vi.fn<() => Promise<unknown>>(held);
  const settings = await openRule({
    hosts: { list: async () => [{ id: "host-1", name: "Dev PC" }] },
    projects: { list },
  });
  fireEvent.click(settings.getByRole("button", { name: "Change agent settings" }));
  expect(settings.getByLabelText("Loading the project's name")).toBeTruthy();
  expect(settings.queryByText(/proj_8f3/)).toBeNull();
  const folder = settings.getByRole("combobox", { name: "Folder" });
  fireEvent.keyDown(folder, { key: "Enter" });
  expect(document.body.textContent).toContain("Loading folders");
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });

  // Reopening starts another read; this one fails, and Retry shows loading again.
  list.mockRejectedValueOnce(new Error("offline"));
  fireEvent.click(settings.getByRole("button", { name: "Close agent settings" }));
  fireEvent.click(settings.getByRole("button", { name: "Change agent settings" }));
  await settings.findByText("Could not load projects.");
  expect(settings.queryByLabelText("Loading the project's name")).toBeNull();
  list.mockResolvedValueOnce([project]);
  fireEvent.click(settings.getByRole("button", { name: "Retry" }));
  expect(settings.queryByRole("alert")).toBeNull();
  await waitFor(() =>
    expect(settings.getByRole("combobox", { name: "Project" }).textContent).toBe("Orchard"),
  );
});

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

const review = {
  id: "first",
  repo: "orchard/app",
  prNumber: 41,
  prTitle: "Persist the queue",
  prAuthor: "sam",
  headSha: "abc123",
  ruleName: "quality",
  mode: "live",
  startedAt: 10,
  reviewed: false,
  findingCount: 1,
  topPriority: 1,
};
const page = { rows: [review], total: 1, repos: ["orchard/app"], previous: null, next: null };

async function mountInbox(listReviews: (input: { query: string }) => unknown, rpc: Rpc = {}) {
  const panel = await nav();
  const slot = renderSlot(
    panel,
    { subPath: "reviews/first", experimental_search: "q=zzz" },
    {
      rpc: {
        reviewDetail: held,
        listReviews: (input) => {
          if (
            !input ||
            typeof input !== "object" ||
            !("query" in input) ||
            typeof input.query !== "string"
          )
            throw new Error("Expected a search query");
          return listReviews({ query: input.query });
        },
        ...rpc,
      },
    },
  );
  const Panel = panel.component;
  const search = (value: string) =>
    slot.lifecycle.rerender(<Panel subPath="reviews/first" experimental_search={value} />);
  return { slot, search };
}

it("drops the previous search's rows once the new search fails", async () => {
  const { slot, search } = await mountInbox(({ query }) => {
    if (query) return page;
    throw new Error("offline");
  });
  await slot.findByText("Persist the queue");
  search("");
  await slot.findByText("Reviews unavailable.");
  expect(slot.queryByText("Persist the queue")).toBeNull();
  expect(slot.container.querySelector('[aria-busy="true"][class*="overflow-y-auto"]')).toBeNull();
});

it("does not call an excerpt all there is before the full review was asked for", async () => {
  const detail = {
    run: { ...review, status: "commented", detail: null, threadId: null },
    comments: [
      {
        githubId: "17",
        kind: "summary",
        path: null,
        line: null,
        url: null,
        priority: null,
        attribution: "marker",
        bodyExcerpt: "Retry after…",
        body: null,
        diffHunk: null,
      },
    ],
    saved: { feedback: null, updatedAt: null, revision: 0 },
    viewer: "reader",
  };
  const slot = await mountUnanswered(
    renderSlot,
    await nav(),
    { subPath: "reviews/first" },
    { rpc: { listReviews: () => page, reviewDetail: () => detail } },
  );
  expect(await slot.findByText("Loading full review…")).toBeTruthy();
  expect(slot.queryByText("Saved excerpt")).toBeNull();
  expect(slot.queryByText(/Reconnecting to BB/)).toBeNull();

  // Offline nothing is being read, so the excerpt is what there is.
  await slot.behavior.setRealtimeConnectionState("reconnecting");
  expect(slot.queryByText("Saved excerpt")).not.toBeNull();
  expect(slot.queryByText("Loading full review…")).toBeNull();
  await slot.behavior.setRealtimeConnectionState("connecting");
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  fireEvent(window, new Event("offline"));
  expect(slot.queryByText("Saved excerpt")).not.toBeNull();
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

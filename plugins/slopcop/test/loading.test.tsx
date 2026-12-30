// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vite-plus/test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { failedRead, mountUnanswered } from "@bb-plugins/testing/unanswered";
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

it("waits for the server's own gh check, hears it end, and says when GitHub did not answer", async () => {
  let answer: object = { ghLogin: null, ghCheck: "pending" };
  const slot = await mount("", { status: () => answer });
  await slot.findByText(/No rules/);
  expect(slot.queryByText("gh not authenticated")).toBeNull();
  expect(slot.queryByText("Checking gh…")).not.toBeNull();
  expect(shimmer(slot.container)).not.toBeNull();

  answer = { ghLogin: null, ghCheck: "unreachable" };
  await slot.behavior.emitRealtime("gh-checked", {});
  await slot.findByText(/gh status unavailable/);
  expect(shimmer(slot.container)).toBeNull();

  answer = { ghLogin: "octocat", ghCheck: "done" };
  fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  await slot.findByText("gh: octocat");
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

it("does not tell someone to create a rule while their rules are still loading", async () => {
  const slot = await mount("activity", { listRules: held });
  await slot.findByText(/No runs yet/);
  expect(slot.container.textContent).not.toContain("Create a rule");
});

it("shows loading, not the old error, while reads restarted by a reconnect run", async () => {
  let reading: () => unknown = () => {
    throw new Error("Can't reach bb.");
  };
  const slot = await mount("", { listRules: () => reading(), status: () => reading() });
  await slot.findByRole("alert");
  reading = held;
  await slot.behavior.setRealtimeConnectionState("reconnecting");
  await slot.behavior.setRealtimeConnectionState("connected");
  expect(slot.queryByRole("alert")).toBeNull();
  expect(slot.queryByText(/gh status unavailable/)).toBeNull();
  expect(slot.queryByText("Loading rules…")).not.toBeNull();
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

it("reads the machine a closed summary names, and holds its place until then", async () => {
  let answer!: (machines: unknown) => void;
  const settings = await openRule({
    hosts: { list: () => new Promise((resolve) => (answer = resolve)) },
  });
  expect(settings.queryByText(/Selected machine/)).toBeNull();
  expect(settings.getByLabelText("Loading the machine's name")).toBeTruthy();
  await act(async () => answer([{ id: "host-1", name: "Dev PC" }]));
  expect(settings.getByText("Fresh worktree · Dev PC")).toBeTruthy();
});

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
const empty = { ...page, rows: [], total: 0 };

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

it("does not repeat an empty search result as 'No reviews yet' while every review loads", async () => {
  const { slot, search } = await mountInbox(({ query }) => (query ? empty : held()));
  await slot.findByText("No matching reviews");
  search("");
  expect(slot.queryByText("No reviews yet")).toBeNull();
  expect(await slot.findByLabelText("Loading reviews")).toBeTruthy();
});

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

it("holds the repository choices open until a page of reviews names them", async () => {
  const { slot } = await mountInbox(held);
  const trigger = await slot.findByRole("button", { name: "Filter and export" });
  fireEvent.keyDown(trigger, { key: "Enter" });
  expect(await slot.findByText("Loading repositories")).toBeTruthy();
});

it("counts the rows on screen, not the page that is still loading", async () => {
  const pages = (input: { page?: number }) =>
    input.page ? held() : { ...page, total: 60, next: "later" };
  const { slot, search } = await mountInbox(pages as never);
  await slot.findByText("1–1 of 60");
  search("q=zzz&page=1");
  expect(slot.queryByText("1–1 of 60")).not.toBeNull();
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

it("goes back to loading on Retry in the queue, the reader, the rules and the agent settings", async () => {
  const queue = failedRead();
  const inbox = await mountInbox(queue.read);
  await queue.retry(inbox.slot.container);
  cleanup();

  const reader = failedRead();
  const open = await mountInbox(() => page, { reviewDetail: reader.read });
  await reader.retry(open.slot.container);
  cleanup();

  const rules = failedRead();
  await rules.retry((await mount("", { listRules: rules.read, listRuns: held })).container);
  cleanup();

  const projects = failedRead();
  const settings = await openRule({ projects: { list: projects.read } });
  fireEvent.click(settings.getByRole("button", { name: "Change agent settings" }));
  await projects.retry(screen.getByLabelText("Agent settings"));
});

it("reads the lists again when agent settings open, never when they close", async () => {
  const machines = vi.fn<() => Promise<unknown>>(async () => {
    throw new Error("offline");
  });
  const settings = await openRule({
    hosts: { list: machines },
    projects: { list: async () => [] },
  });
  await settings.findByText("Fresh worktree · Selected machine");
  machines.mockImplementation(held);
  fireEvent.click(settings.getByRole("button", { name: "Change agent settings" }));
  expect(machines).toHaveBeenCalledTimes(2);
  expect(settings.queryByRole("alert")).toBeNull();
  // Closing used to bring the first failure back under a third read.
  fireEvent.click(settings.getByRole("button", { name: "Close agent settings" }));
  expect(machines).toHaveBeenCalledTimes(2);
  expect(settings.queryByText(/Selected machine/)).toBeNull();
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

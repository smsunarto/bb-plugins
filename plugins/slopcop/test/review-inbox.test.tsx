// @vitest-environment jsdom
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { PluginRpcHandlers } from "@get-bb/plugin-sdk";
import { shortAge } from "../lib/age";
import { feedbackContract, reviewTag, type ReviewDetail } from "../lib/feedback-contract";

const run = {
  id: "first",
  repo: "orchard/app",
  prNumber: 41,
  prTitle: "Persist the queue",
  prAuthor: "sam",
  headSha: "abc123",
  ruleName: "quality",
  mode: "live" as const,
  startedAt: 10,
};

function detail(id = "first"): ReviewDetail {
  return {
    run: {
      ...run,
      id,
      prTitle: id === "first" ? run.prTitle : "Another review",
      status: "commented",
      detail: null,
      threadId: null,
    },
    comments: [
      {
        githubId: "17",
        kind: "inline",
        path: "jobs.ts",
        line: 7,
        url: null,
        priority: 1,
        attribution: "marker",
        bodyExcerpt: "Retry after…",
        body: "`P1` `J · lost behavior`\n\nRetry after a failed write.",
        diffHunk: null,
      },
    ],
    saved: { feedback: null, updatedAt: null, revision: 0 },
    viewer: "reader",
  };
}

const rows = [
  { ...run, reviewed: false, findingCount: 1, topPriority: 1 as const },
  {
    ...run,
    id: "second",
    prNumber: 40,
    prTitle: "Another review",
    reviewed: false,
    findingCount: 0,
    topPriority: null,
  },
];

async function mount(
  overrides: Partial<PluginRpcHandlers<typeof feedbackContract>> = {},
  id = "first",
  search = "",
) {
  const app = await loadPluginApp(() => import("../app"));
  const panel = app.navPanels[0]!;
  const slot = renderSlot<React.ComponentProps<typeof panel.component>, typeof feedbackContract>(
    panel,
    { subPath: "reviews/" + id, experimental_search: search },
    {
      pluginId: "slopcop",
      experimental_rpcContract: feedbackContract,
      rpc: {
        listReviews: () => ({ rows, total: 2, repos: ["orchard/app"], previous: null, next: null }),
        reviewDetail: ({ runId }) => detail(runId),
        saveFeedback: ({ feedback }) => ({ feedback, revision: 1, updatedAt: 100 }),
        completeReview: () => ({ missing: 0 }),
        exportFeedback: () => ({ entries: [], next: null }),
        ...overrides,
      },
    },
  );
  return slot;
}

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

it("advances across a page edge without skipping the row that shifts into the pending queue", async () => {
  const slot = await mount(
    {
      listReviews: () => ({
        rows,
        total: 3,
        repos: ["orchard/app"],
        previous: null,
        next: "third",
      }),
    },
    "second",
    "?filter=pending",
  );
  await slot.findByRole("radio", { name: "Helpful" }, { timeout: 3500 });
  fireEvent.click(slot.getByRole("button", { name: "Next review" }));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
    options: { subPath: "reviews/third", experimental_search: "filter=pending&page=1" },
  });
  // The test host records navigation without changing the selected run.
  fireEvent.click(slot.getByText("Helpful"));
  fireEvent.click(slot.getByRole("button", { name: "Save & next" }));
  await waitFor(() => expect(slot.inspection.navigateCalls).toHaveLength(2));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
    options: { subPath: "reviews/third", experimental_search: "filter=pending" },
  });
});

it("rates the review and finding, preserves a failed note and navigates only after acknowledgement", async () => {
  const save = vi
    .fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({
      feedback: {
        rating: "mixed",
        note: "Try a reconnect.",
        findings: [{ githubId: "17", rating: "false_positive", note: "Already retried." }],
      },
      revision: 1,
      updatedAt: 100,
    });
  const slot = await mount({ saveFeedback: save });
  await slot.findByText("Retry after a failed write.");
  expect(slot.getByText("J · lost behavior")).toBeTruthy();
  fireEvent.click(slot.getByText("Mixed"));
  fireEvent.click(slot.getByText("False positive"));
  fireEvent.click(slot.getByRole("button", { name: "Add note · jobs.ts:7" }));
  expect(document.activeElement).toBe(slot.getByLabelText("Note · jobs.ts:7"));
  fireEvent.change(slot.getByLabelText("Note · jobs.ts:7"), {
    target: { value: "Already retried." },
  });
  fireEvent.click(slot.getByRole("button", { name: "Add note · Overall feedback" }));
  fireEvent.change(slot.getByLabelText("Note · Overall feedback"), {
    target: { value: "Try a reconnect." },
  });
  fireEvent.click(slot.getByRole("button", { name: "Save & next" }));
  await slot.findByText(/could not be saved/);
  expect(slot.inspection.navigateCalls).toHaveLength(0);
  expect(slot.getByLabelText("Note · jobs.ts:7")).toHaveProperty("value", "Already retried.");
  fireEvent.click(slot.getByRole("button", { name: "Save & next" }));
  await waitFor(() =>
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
      method: "toPluginPanel",
      path: "slopcop",
      options: { subPath: "reviews/second" },
    }),
  );
  expect(save).toHaveBeenCalledTimes(2);
  expect(save.mock.calls[1]![0]).toEqual({
    runId: "first",
    expectedRevision: 0,
    feedback: {
      rating: "mixed",
      note: "Try a reconnect.",
      findings: [{ githubId: "17", rating: "false_positive", note: "Already retried." }],
    },
  });
});

it("keeps edits per run across remounts and reconnects and surfaces a concurrent revision", async () => {
  const current = detail();
  const first = await mount();
  fireEvent.click(await first.findByText("Helpful"));
  first.lifecycle.unmount();
  const other = await mount({}, "second");
  await other.findByText("Helpful");
  expect(other.queryByText("Unsaved")).toBeNull();
  other.lifecycle.unmount();
  const slot = await mount({ reviewDetail: () => current });
  await slot.findByText("Unsaved");
  await slot.behavior.setRealtimeConnectionState("reconnecting");
  expect(slot.getByRole("button", { name: "Save feedback" })).toHaveProperty("disabled", true);
  current.saved = {
    revision: 1,
    updatedAt: 23,
    feedback: { rating: "unhelpful", note: "Wrong issue.", findings: [] },
  };
  await slot.behavior.setRealtimeConnectionState("connected");
  await slot.behavior.experimental_invalidateRpc([reviewTag("first")]);
  await slot.findByText(/changed on another device/);
  expect(slot.getByRole("button", { name: "Save changes" })).toHaveProperty("disabled", true);
  fireEvent.click(slot.getByRole("button", { name: "Load saved" }));
  expect(slot.queryByText("Unsaved")).toBeNull();
  expect(slot.getByText("Unhelpful").closest("button")?.getAttribute("aria-checked")).toBe("true");
});

it("keeps an excerpt readable and editable during unrelated pending work, then fills it without dropping edits", async () => {
  let current = detail();
  current.comments[0]!.body = null;
  const queue = Promise.withResolvers<{
    rows: typeof rows;
    total: number;
    repos: string[];
    previous: null;
    next: null;
  }>();
  const gate = Promise.withResolvers<{ missing: number }>();
  const slot = await mount({
    listReviews: () => queue.promise,
    reviewDetail: () => current,
    completeReview: () => gate.promise,
  });
  await slot.findByText("Retry after…");
  fireEvent.click(slot.getByText("Valid"));
  expect(slot.getByText("Unsaved")).toBeTruthy();
  current = detail();
  await act(async () => {
    queue.resolve({ rows, total: 2, repos: ["orchard/app"], previous: null, next: null });
    gate.resolve({ missing: 0 });
  });
  await slot.behavior.experimental_invalidateRpc([reviewTag("first")]);
  await slot.findByText("Retry after a failed write.");
  expect(slot.getByText("Unsaved")).toBeTruthy();
  expect(slot.inspection.sdkCalls).toHaveLength(0);
});

it("never replaces a newer selection with a late response for the previous PR", async () => {
  const gate = Promise.withResolvers<ReviewDetail>();
  const read = vi.fn(({ runId }: { runId: string }) =>
    runId === "first" ? gate.promise : detail(runId),
  );
  const slot = await mount({ reviewDetail: read });
  await waitFor(() => expect(read).toHaveBeenCalled());
  const app = await loadPluginApp(() => import("../app"));
  const Panel = app.navPanels[0]!.component;
  slot.lifecycle.rerender(<Panel subPath="reviews/second" />);
  await slot.findByRole("heading", { name: "Another review" });
  fireEvent.click(slot.getByText("Helpful"));
  await act(async () => gate.resolve(detail()));
  expect(slot.getByRole("heading", { name: "Another review" })).toBeTruthy();
  expect(slot.queryByRole("heading", { name: "Persist the queue" })).toBeNull();
  expect(slot.getByText("Unsaved")).toBeTruthy();
});

it("keeps editing available but stops saves when the browser goes offline before the socket", async () => {
  const slot = await mount();
  fireEvent.click(await slot.findByText("Helpful"));
  const status = vi.spyOn(window.navigator, "onLine", "get");
  try {
    status.mockReturnValue(false);
    fireEvent(window, new Event("offline"));
    expect(slot.getByRole("button", { name: "Save feedback" })).toHaveProperty("disabled", true);
    fireEvent.click(slot.getByText("Mixed"));
    status.mockReturnValue(true);
    fireEvent(window, new Event("online"));
    expect(slot.getByRole("button", { name: "Save feedback" })).toHaveProperty("disabled", false);
    expect(slot.getByText("Mixed").closest("button")?.getAttribute("aria-checked")).toBe("true");
  } finally {
    status.mockRestore();
  }
});

it("keeps the note field open while replacing a saved note and removes feedback only on explicit save", async () => {
  const current = detail();
  current.saved = {
    revision: 1,
    updatedAt: 10,
    feedback: { rating: null, note: "A saved note", findings: [] },
  };
  const save = vi.fn().mockResolvedValue({ revision: 2, updatedAt: 20, feedback: null });
  const slot = await mount({ reviewDetail: () => current, saveFeedback: save });
  const note = await slot.findByLabelText("Note · Overall feedback");
  expect(document.activeElement).not.toBe(note);
  fireEvent.change(note, { target: { value: "" } });
  expect(slot.getByLabelText("Note · Overall feedback")).toBe(note);
  fireEvent.keyDown(note, { key: "Enter", ctrlKey: true });
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(slot.getByRole("button", { name: "Remove feedback" }));
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  expect(save.mock.calls[0]![0]).toEqual({ runId: "first", expectedRevision: 1, feedback: null });
});

const guide =
  "> 🔁 **Want another pass?** Push your changes, then comment `@again` on this PR. SlopCop only re-reviews when asked, and the follow-up checks the new commits and your replies to these comments.";

function shadowDetail(body: string | null, threadId: string | null = "thr_review") {
  const current = detail();
  Object.assign(current.run, { mode: "shadow", status: "shadowed", threadId });
  current.comments = [
    {
      ...current.comments[0]!,
      githubId: null,
      kind: "summary",
      path: null,
      line: null,
      priority: null,
      body,
      bodyExcerpt:
        guide +
        " Split **these changes**. Use `proto`. --- ### Inline comments **`file.ts:1`** *(P2 · C)* Add a guard…",
    },
  ];
  return current;
}

it("renders a flattened shadow excerpt as Markdown even if there is no thread to recover it from", async () => {
  const complete = vi.fn().mockResolvedValue({ missing: 1 });
  const slot = await mount({
    reviewDetail: () => shadowDetail(null, null),
    completeReview: complete,
  });
  const md = await slot.findByTestId("bb-markdown");
  expect(md.textContent).toContain(
    "Split **these changes**. Use `proto`.\n\n---\n\n### Inline comments\n\n",
  );
  expect(md.textContent).not.toContain("Want another pass?");
  expect(slot.getByText("Saved excerpt")).toBeTruthy();
  expect(complete).not.toHaveBeenCalled();
  fireEvent.click(slot.getByRole("button", { name: "How to request another pass" }));
  expect(
    slot.getAllByTestId("bb-markdown").some((node) => node.textContent?.includes("`@again`")),
  ).toBe(true);
});

it("keeps a note while restoring a shadow and sends feedback for the specific inline comment", async () => {
  const gate = Promise.withResolvers<{ missing: number }>();
  const complete = vi.fn(() => gate.promise);
  const save = vi.fn().mockResolvedValue({ feedback: null, revision: 1, updatedAt: 15 });
  let current = shadowDetail(null);
  const slot = await mount({
    reviewDetail: () => current,
    completeReview: complete,
    saveFeedback: save,
  });
  await slot.findByText(/Loading full review/);
  fireEvent.click(slot.getByRole("button", { name: "Add note · Overall feedback" }));
  fireEvent.change(slot.getByLabelText("Note · Overall feedback"), {
    target: { value: "Add coverage." },
  });
  current = shadowDetail(guide + "\n\nSplit **these changes**.\n\n- One\n- Two");
  current.comments.push({
    ...detail().comments[0]!,
    githubId: null,
    shadowId: "shadow:sample:0",
    category: "J",
    body: "Keep the write.",
  });
  await act(async () => gate.resolve({ missing: 0 }));
  await slot.behavior.experimental_invalidateRpc([reviewTag("first")]);
  await slot.findByText("Keep the write.");
  expect(slot.getByLabelText("Note · Overall feedback")).toHaveProperty("value", "Add coverage.");
  fireEvent.click(slot.getByRole("radio", { name: "Valid" }));
  fireEvent.click(slot.getByRole("button", { name: "Save feedback" }));
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  expect(save.mock.calls[0]![0].feedback).toEqual({
    rating: null,
    note: "Add coverage.",
    findings: [{ shadowId: "shadow:sample:0", rating: "valid", note: "" }],
  });
  expect(complete).toHaveBeenCalledOnce();
});

it("preserves ordinary Markdown quotes, inline code and heading syntax in unposted drafts", async () => {
  const quote = "> **A quote**\n\n## Notes\n\nKeep `pending`.";
  const slot = await mount({ reviewDetail: () => shadowDetail(quote) });
  expect((await slot.findByTestId("bb-markdown")).textContent).toBe(quote);
  expect(slot.queryByText("How to request another pass")).toBeNull();
});

it("can discard feedback on a removed finding without changing its identifier or creating a second draft", async () => {
  const current = detail();
  current.comments = [];
  current.saved = {
    revision: 2,
    updatedAt: 10,
    feedback: { rating: null, note: "", findings: [{ githubId: "17", rating: "valid", note: "" }] },
  };
  const slot = await mount({ reviewDetail: () => current });
  fireEvent.click(await slot.findByRole("radio", { name: "Valid" }));
  expect(slot.getByRole("button", { name: "Remove feedback" })).toBeTruthy();
  expect(slot.queryByText(/no longer in the review/)).toBeNull();
});

it("closes only the clipped emphasis and code in an excerpt before handing it to BB", async () => {
  const current = shadowDetail(null, null);
  current.comments[0]!.bodyExcerpt = "Check `a ** b` first. **Save `jobs.ts…";
  const slot = await mount({ reviewDetail: () => current });
  expect((await slot.findByTestId("bb-markdown")).textContent).toBe(
    "Check `a ** b` first. **Save `jobs.ts…`**",
  );
  expect(current.comments[0]!.bodyExcerpt).toBe("Check `a ** b` first. **Save `jobs.ts…");
});

it("focuses search with slash and leaves typing and keyboard navigation in their own contexts", async () => {
  const slot = await mount();
  await slot.findByText("Helpful");
  const root = slot.getByRole("region", { name: "SlopCop review inbox" });
  expect(slot.queryByRole("searchbox")).toBeNull();
  fireEvent.keyDown(root, { key: "/" });
  const search = slot.getByRole("searchbox", { name: "Search reviews" });
  expect(document.activeElement).toBe(search);
  fireEvent.keyDown(search, { key: "j" });
  expect(slot.inspection.navigateCalls).toHaveLength(0);
  fireEvent.keyDown(search, { key: "Escape" });
  expect(document.activeElement).toBe(root);
  expect(slot.queryByRole("searchbox")).toBeNull();
  fireEvent.keyDown(root, { key: "j" });
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
    options: { subPath: "reviews/second" },
  });
});

it("shows the latest age unit that fits a queue row", () => {
  const now = Date.UTC(2026, 11, 28, 12);
  const minutes = (count: number) => shortAge(now - count * 60_000, now);
  expect([minutes(0), minutes(38), minutes(150), minutes(3 * 1440)]).toEqual([
    "now",
    "38m",
    "2h",
    "3d",
  ]);
  expect(minutes(10 * 1440)).toMatch(/18/);
  // A server clock slightly ahead of this one never reads as a negative age.
  expect(minutes(-1)).toBe("now");
});

it("says in the row whether a review is finished and how urgent its findings are", async () => {
  const slot = await mount({
    listReviews: () => ({
      rows: [{ ...rows[0]!, reviewed: true }, rows[1]!],
      total: 2,
      repos: ["orchard/app"],
      previous: null,
      next: null,
    }),
  });
  const queue = await slot.findByRole("complementary", { name: "Review queue" });
  const [first, second] = await within(queue).findAllByRole("button", { name: /#4[01]/ });
  expect(first!.textContent).toContain("Reviewed");
  expect(first!.textContent).toContain("1 finding, most urgent P1");
  expect(second!.textContent).not.toContain("Reviewed");
  expect(second!.textContent).not.toMatch(/finding|P\d/);
});

it("filters the queue beside the reader without closing the open review", async () => {
  const slot = await mount({}, "second");
  await slot.findByRole("heading", { name: "Another review" });
  const trigger = slot.getByRole("button", { name: "Filter and export" });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "Enter" });
  fireEvent.click(await slot.findByRole("menuitemradio", { name: "Needs feedback" }));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
    options: { subPath: "reviews/second", experimental_search: "filter=pending" },
  });
});

it("keeps what was typed after a search was sent, and follows a query cleared elsewhere", async () => {
  const slot = await mount({}, "first", "?q=que");
  const app = await loadPluginApp(() => import("../app"));
  const Panel = app.navPanels[0]!.component;
  const search = (await slot.findByRole("searchbox")) as HTMLInputElement;
  expect(search.value).toBe("que");
  fireEvent.change(search, { target: { value: "queu" } });
  await waitFor(() =>
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
      options: { experimental_search: "q=queu" },
    }),
  );
  fireEvent.change(search, { target: { value: "queue" } });
  slot.lifecycle.rerender(<Panel subPath="reviews/first" experimental_search="?q=queu" />);
  expect(search.value).toBe("queue");
  await waitFor(() =>
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
      options: { experimental_search: "q=queue" },
    }),
  );
  slot.lifecycle.rerender(<Panel subPath="reviews/first" experimental_search="?q=other" />);
  expect(search.value).toBe("other");
});

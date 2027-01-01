// @vitest-environment jsdom
import { pathChangeKey, reviewedByThreadIn } from "../../core/checkout-work.ts";
import { EMPTY_GUIDE_VIEW } from "../../core/guide.ts";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import {
  makeChangeDetail,
  makeChangeFile,
  makeChangeReview,
  makeChangeRow,
  makeDraft,
  makeFilePatch,
  makePatch,
  makeReviewItem,
  mapKeys,
} from "../../../test/builders.ts";
import { installJsdomShims } from "../../../test/jsdom.ts";
import {
  renderSourceControl,
  PageWithDetails,
  resetReviewStores,
  type SourceControlHandlers as Handlers,
} from "../../../test/review-harness.ts";
import { useMemo, useState } from "react";
import { changeKeySchema, checksTag, reviewTag, type ChangeKey } from "../../core/ids.ts";
import type {
  BatchInput,
  BatchView,
  ChangeReview,
  Draft,
  DraftInput,
  ReviewItem,
} from "../../core/items.ts";
import { reviewPath, type ChangeDetail, type ReviewLocation } from "../../core/review.ts";
import { ChangeDirective } from "../chat-card.tsx";
import { FindingsCard } from "../findings-card.tsx";
import { ReviewPanel } from "../review-entry.tsx";
import { annotationProbe } from "./annotations.tsx";
import { ReviewHostContext } from "./hooks.ts";

installJsdomShims();

const KEY: ChangeKey = changeKeySchema.parse("local:host-a:/work/.git:scott/local");
const HEAD = "c0ffee1";
const PATH = "src/a.ts";
const PATCH = makePatch(PATH);

const ROW = makeChangeRow({
  key: KEY,
  repo: "bb-plugins",
  title: "A local change",
  branch: "scott/local",
  state: "local",
  hostId: "host-a",
  line: "Local",
});

// A Change with no pull request: its files come from the checkout host.
const DETAIL: ChangeDetail = makeChangeDetail({
  row: ROW,
  head: HEAD,
  revision: { head: HEAD, base: "b0", source: { kind: "host", hostId: "host-a", path: "/work" } },
  status: { label: "Pushed", tone: "pushed", number: null, noPullRequest: true },
});

const finding = (n: number, line: number): ReviewItem =>
  makeReviewItem({
    id: `you:draft-${n}`,
    priority: n === 1 ? 0 : 2,
    title: `Finding ${n}`,
    body: `Body of finding ${n}.`,
    anchor: { path: PATH, line, startLine: null, side: "RIGHT", head: HEAD },
  });

/** A GitHub thread's item, which a reader answers with Reply. */
const comment = (n: number, line: number): ReviewItem =>
  makeReviewItem({
    ...finding(n, line),
    id: `gh:thread-${n}`,
    origin: { kind: "forge", author: "mira", bot: false, slopcop: false },
    priority: null,
    title: null,
    body: `Comment ${n}.`,
  });

/** The server's review store, as the handlers below keep it. */
function reviewServer(items: ReviewItem[], extra: Partial<ChangeReview> = {}) {
  const state = makeChangeReview({ items, ...extra });
  const saved: DraftInput[] = [];
  const sent: BatchInput[] = [];
  const handlers: Partial<Handlers> = {
    reviewForChange: ({ keys }) => mapKeys(keys, () => structuredClone(state)),
    setSelected: ({ ids, selected }) => {
      const set = new Set(state.selected);
      for (const id of ids) {
        if (selected) set.add(id);
        else set.delete(id);
      }
      state.selected = [...set];
      return { ok: true as const };
    },
    saveDraft: ({ draft }) => {
      saved.push(draft);
      const stored: Draft = { ...draft, state: "pending", createdAt: 1, updatedAt: 1 };
      state.drafts = [...state.drafts.filter((old) => old.id !== draft.id), stored];
      return { ok: true as const, draft: stored };
    },
    deleteDraft: ({ id }) => {
      state.drafts = state.drafts.filter((draft) => draft.id !== id);
      return { ok: true as const };
    },
    dismissItem: ({ id }) => {
      state.items = state.items.filter((item) => item.id !== id);
      state.selected = state.selected.filter((selected) => selected !== id);
      return { ok: true as const };
    },
    setTray: ({ tray }) => {
      state.tray = tray;
      return { ok: true as const };
    },
    agentTargets: () => ({
      targets: [
        { threadId: "thread-a", title: "Source control core", status: "idle", relation: "branch" },
      ],
    }),
    sendBatch: ({ batch }) => {
      sent.push(batch);
      const view: BatchView = {
        ...batch,
        state: "sent",
        phase: "fixing",
        problem: null,
        createdAt: 1,
        sentAt: 2,
        threadId: batch.target.kind === "thread" ? batch.target.threadId : "thread-new",
        url: null,
        agent: "running",
      };
      state.batches = [view, ...state.batches.filter((old) => old.id !== batch.id)];
      state.selected = state.selected.filter((id) => !batch.itemIds.includes(id));
      return view;
    },
    stopAgent: () => ({ ok: true as const }),
  };
  return { state, saved, sent, handlers };
}

/** The review page and the thread tab's card, both on screen, as when the page is split beside a thread. */
function Both() {
  return (
    <>
      <PageWithDetails subPath={reviewPath({ key: KEY })} />
      <div data-testid="thread-tab">
        <FindingsCard changeKey={KEY} threadId="thread-a" head={HEAD} forge="read" visible />
      </div>
    </>
  );
}

function PhoneReview() {
  const [location, go] = useState<Partial<ReviewLocation> & { key: ChangeKey }>({
    key: KEY,
    tab: "files",
  });
  const host = useMemo(() => ({ go }), [go]);
  return (
    <ReviewHostContext.Provider value={host}>
      <ReviewPanel subPath={reviewPath(location)} />
    </ReviewHostContext.Provider>
  );
}

const render = (review: Partial<Handlers>, detail: ChangeDetail = DETAIL, component = Both) =>
  renderSourceControl(
    component,
    {},
    {
      changeDetail: ({ keys }) => mapKeys(keys, detail),
      checksForChange: ({ keys }) => mapKeys(keys, { read: null, problem: null }),
      changeFiles: () => ({ ok: true as const, files: [makeChangeFile(PATH)], more: false }),
      changePatches: () => ({ ok: true as const, value: { files: [makeFilePatch(PATH, PATCH)] } }),
      ...review,
    },
  );

beforeEach(() => {
  resetReviewStores();
  annotationProbe.onRender = null;
});
const width = window.innerWidth;
afterEach(() => {
  cleanup();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
});

test("once a thread works in the checkout, the guide status points at the thread's review", async () => {
  const key = pathChangeKey({ hostId: "host-a", path: "/srv/dotfiles", branch: "scott/zsh" });
  const why = reviewedByThreadIn("/srv/dotfiles");
  const slot = render(
    {
      ...reviewServer([]).handlers,
      guideForChange: ({ keys }) =>
        Object.fromEntries(
          keys.map((each) => [
            each,
            { ...EMPTY_GUIDE_VIEW, problem: { kind: "unavailable" as const, detail: why } },
          ]),
        ),
    },
    { ...DETAIL, listed: changeKeySchema.parse("local:host-a:/srv/dotfiles/.git:scott/zsh") },
    () => <ReviewPanel subPath={reviewPath({ key })} />,
  );
  // The guide's line gives the reason as it is, not as a failure to write one.
  expect((await slot.findByTestId("sc-guide-status")).textContent).toBe(
    `${why} Files stay in path order.`,
  );
});

// ── Sending ────────────────────────────────────────────────────────────

function failedBatch(): BatchView {
  return {
    id: "batch-1",
    head: HEAD,
    itemIds: [finding(1, 2).id],
    draftIds: [],
    destination: "agent",
    target: { kind: "thread", threadId: "thread-a" },
    state: "failed",
    phase: "failed",
    problem: { kind: "failed", site: "bb", detail: "The thread refused it." },
    createdAt: 1,
    sentAt: null,
    threadId: "thread-a",
    url: null,
    agent: null,
  };
}

test("in a thread's side panel, the tray asks for agent targets with that thread as the opener", async () => {
  const server = reviewServer([finding(1, 2)]);
  const asked: unknown[] = [];
  /** The review as a thread's Review tab hosts it. */
  function InThreadPanel() {
    const host = useMemo(() => ({ go: () => undefined, threadId: "thread-opener" }), []);
    return (
      <ReviewHostContext.Provider value={host}>
        <ReviewPanel subPath={reviewPath({ key: KEY })} />
      </ReviewHostContext.Provider>
    );
  }
  const slot = render(
    {
      ...server.handlers,
      agentTargets: (input) => {
        asked.push(input);
        return { targets: [] };
      },
    },
    DETAIL,
    InThreadPanel,
  );
  // No sidebar of bb's holds the details here: one press folds them out in place.
  fireEvent.click(await slot.findByTestId("sc-review-signals"));
  const rail = await slot.findByTestId("sc-rail-review");
  fireEvent.click(within(rail).getAllByTestId("sc-review-check")[0]!);
  fireEvent.click(slot.getByTestId("sc-send"));
  await slot.findByTestId("sc-tray");
  await waitFor(() => expect(asked).toEqual([{ key: KEY, opener: "thread-opener" }]));
});

test("a failed batch says why and Retry sends it again under the same id", async () => {
  const server = reviewServer([finding(1, 2)], { batches: [failedBatch()] });
  const slot = render(server.handlers);
  const banner = await slot.findByTestId("sc-batch-banner");
  expect(banner.textContent).toContain("Couldn't send. The thread refused it.");
  fireEvent.click(within(banner).getByTestId("sc-batch-retry"));
  await waitFor(() => expect(server.sent).toHaveLength(1));
  const { id, head, itemIds, draftIds, destination, target } = failedBatch();
  expect(server.sent[0]).toEqual({ id, head, itemIds, draftIds, destination, target });
});

// ── The chat card ──────────────────────────────────────────────────────

const MESSAGE = { id: "m1", threadId: "thread-a", turnId: null, projectId: null };

function renderCard(
  rpc: Partial<Handlers>,
  attributes: Record<string, string> = { key: encodeURIComponent(KEY), revision: HEAD },
) {
  return renderSourceControl(
    ChangeDirective,
    { attributes, source: "", message: MESSAGE, openWorkspaceFile: null },
    {
      checksForChange: ({ keys }) => mapKeys(keys, { read: null, problem: null }),
      ...reviewServer([finding(1, 2)]).handlers,
      ...rpc,
    },
  );
}

test("late checks for a different commit cannot mark the current chat card as passed", async () => {
  const detail = makeChangeDetail({
    row: { ...ROW, number: 12, state: "open" },
    head: HEAD,
  });
  let head = HEAD;
  const check = {
    name: "Lint",
    workflow: null,
    url: null,
    startedAt: null,
    completedAt: null,
    outcome: "passed" as const,
  };
  const card = renderCard({
    changeDetail: ({ keys }) => mapKeys(keys, detail),
    checksForChange: ({ keys }) =>
      mapKeys(keys, {
        read: { value: { head, rows: [check], more: false }, at: Date.now() },
        problem: null,
      }),
  });
  expect((await card.findByTestId("sc-card-checks")).textContent).toBe("Passed");
  head = "0ld0000";
  await card.experimental_invalidateRpc([checksTag(KEY)]);
  await waitFor(() => expect(card.queryByTestId("sc-card-checks")).toBeNull());
  expect(card.getByTestId("sc-card").textContent).toContain(ROW.title);
  head = HEAD;
  await card.experimental_invalidateRpc([checksTag(KEY)]);
  expect((await card.findByTestId("sc-card-checks")).textContent).toBe("Passed");
});

test("the rail and the tray list the reader's drafts, and a pick shows each on the diff", async () => {
  const draft = (id: string, line: number, replyTo: string | null): Draft => ({
    id,
    anchor: { path: PATH, line, startLine: null, side: "RIGHT", head: HEAD },
    body: `Draft ${id}.`,
    replyTo,
    state: "pending",
    createdAt: 1,
    updatedAt: 1,
  });
  const server = reviewServer([comment(1, 2)], {
    drafts: [draft("d-line", 3, null), draft("d-reply", 2, comment(1, 2).id)],
  });
  const slot = render(server.handlers);
  const rail = await slot.findByTestId("sc-rail-review");
  const rows = await within(rail).findAllByTestId("sc-review-draft");
  expect(rows.map((row) => row.dataset.draft)).toEqual(["d-line", "d-reply"]);
  expect(rows[0]!.textContent).toContain("a.ts:3");
  // Both are drawn on the diff: one on its line, the reply under the comment it answers.
  await waitFor(() => expect(slot.getAllByTestId("sc-draft")).toHaveLength(2));
  expect(slot.container.querySelector('[data-sc-anchor="draft:d-line"]')).not.toBeNull();

  fireEvent.click(within(rows[0]!).getByRole("button"));
  expect(within(rows[0]!).getByRole("button").getAttribute("aria-current")).toBe("true");
  expect(
    slot.container.querySelector('[data-sc-anchor="draft:d-line"]')?.getAttribute("aria-current"),
  ).toBe("true");

  // A pick in the tray closes it and shows the draft; a reply shows the comment it answers.
  fireEvent.click(slot.getByTestId("sc-send"));
  const tray = await slot.findByTestId("sc-tray");
  const reply = within(tray)
    .getAllByTestId("sc-tray-draft")
    .find((row) => row.dataset.draft === "d-reply")!;
  expect(within(reply).getByTitle("Draft d-reply.").textContent).toBe("Draft d-reply.");
  fireEvent.click(within(reply).getByTestId("sc-tray-reveal"));
  await waitFor(() => expect(slot.queryByTestId("sc-tray")).toBeNull());
  expect(within(rows[1]!).getByRole("button").getAttribute("aria-current")).toBe("true");
  expect(within(rows[0]!).getByRole("button").getAttribute("aria-current")).toBeNull();
  const item = within(rail)
    .getAllByTestId("sc-review-row")
    .find((row) => row.dataset.item === comment(1, 2).id)!;
  // The kit Item draws the focused row's selected fill from aria-current.
  expect(item.getAttribute("aria-current")).toBe("true");
});

/**
 * The review page on a server that pushes the review's invalidation from
 * inside each draft write, as bb's server does: the read it starts can
 * answer after the write's own reply.
 */
function pushingServer(items: ReviewItem[]) {
  const server = reviewServer(items);
  const { saveDraft, deleteDraft } = server.handlers as Required<Handlers>;
  let pushed: Promise<void> = Promise.resolve();
  let failNext = false;
  const slot = render({
    ...server.handlers,
    saveDraft: (input) => {
      if (failNext) {
        failNext = false;
        throw new Error("The server said no.");
      }
      const answer = saveDraft(input);
      pushed = slot.experimental_invalidateRpc([reviewTag(KEY)]);
      return answer;
    },
    deleteDraft: (input) => {
      const answer = deleteDraft(input);
      pushed = slot.experimental_invalidateRpc([reviewTag(KEY)]);
      return answer;
    },
  });
  const shown = () =>
    slot.queryAllByTestId("sc-draft").map((draft) => draft.querySelector("p")?.textContent);
  const reply = async (index: number, text: string) => {
    const annotation = (await slot.findAllByTestId("sc-annotation"))[index]!;
    fireEvent.click(within(annotation).getByTestId("sc-reply"));
    const box = await within(annotation).findByRole("textbox", { name: "Reply" });
    fireEvent.change(box, { target: { value: text } });
    fireEvent.click(within(annotation).getByRole("button", { name: "Add reply" }));
    return annotation;
  };
  const closed = (annotation: HTMLElement) =>
    waitFor(() => expect(within(annotation).queryByRole("textbox")).toBeNull());
  return {
    server,
    slot,
    shown,
    reply,
    closed,
    pushed: () => pushed,
    failNext: () => (failNext = true),
  };
}

test("a comment the server refuses leaves the page and says why; the earlier one stays", async () => {
  const page = pushingServer([comment(1, 2), comment(2, 4)]);
  await page.closed(await page.reply(0, "First."));
  await page.pushed();
  page.failNext();
  const annotation = await page.reply(1, "Refused.");
  expect(await within(annotation).findByRole("alert")).toBeTruthy();
  expect(page.shown()).toEqual(["First."]);
});

test("switching review tabs keeps an excluded draft out of the send", async () => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
  const drafts = ["first", "second"].map((id) => makeDraft({ id, body: id }));
  const server = reviewServer([], { drafts });
  const slot = render(server.handlers, DETAIL, PhoneReview);
  fireEvent.click(await slot.findByRole("button", { name: "Send 2" }));
  const tray = await slot.findByTestId("sc-tray");
  const [first] = within(tray).getAllByTestId("sc-tray-draft");
  fireEvent.click(within(first!).getByText("Remove"));
  fireEvent.keyDown(slot.getByTestId("sc-send"), { key: "Escape" });
  await waitFor(() => expect(slot.queryByTestId("sc-tray")).toBeNull());

  fireEvent.keyDown(slot.getByRole("tab", { name: "Conversation" }), { key: "Enter" });
  expect(slot.getByRole("tab", { name: "Conversation" }).getAttribute("aria-selected")).toBe(
    "true",
  );
  fireEvent.click(slot.getByTestId("sc-send"));
  const nextTray = await slot.findByTestId("sc-tray");
  fireEvent.click(within(nextTray).getByTestId("sc-tray-send"));
  await waitFor(() => expect(server.sent).toHaveLength(1));
  expect(server.sent[0]?.draftIds).toEqual(["second"]);
});

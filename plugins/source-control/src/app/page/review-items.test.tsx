// @vitest-environment jsdom
import { noThreadIn, pathChangeKey, reviewedByThreadIn } from "../../core/checkout-work.ts";
import { EMPTY_GUIDE_VIEW } from "../../core/guide.ts";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test } from "vitest";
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
import { patchLines } from "../review-model.ts";
import { annotationProbe } from "./annotations.tsx";
import { commentLines } from "./line-picker.tsx";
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
    id: `bb:thread-r:${n}`,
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
      <ReviewPanel subPath={reviewPath({ key: KEY })} />
      <div data-testid="thread-tab">
        <FindingsCard changeKey={KEY} threadId="thread-a" head={HEAD} visible />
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
      startReview: () => ({ ok: true as const, threadId: "thread-r", reused: false }),
      ...review,
    },
  );

const checked = (element: Element) => String(element.getAttribute("aria-checked"));

beforeEach(() => {
  resetReviewStores();
  annotationProbe.onRender = null;
});
const width = window.innerWidth;
afterEach(() => {
  cleanup();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
});

test("checking an item in the rail checks it in the diff's annotation and the thread tab's card", async () => {
  const server = reviewServer([finding(1, 2)]);
  const slot = render(server.handlers);
  const rail = await slot.findByTestId("sc-rail-review");
  const railBox = await within(rail).findByTestId("sc-review-check");
  const annotationBox = await slot.findByTestId("sc-annotation-check");
  const cardBox = within(slot.getByTestId("thread-tab")).getByTestId("sc-finding-check");
  expect([railBox, annotationBox, cardBox].map(checked)).toEqual(["false", "false", "false"]);

  fireEvent.click(railBox);
  // Predicted at once in the one shared entry: every surface shows it before the server answers.
  expect(
    [
      within(rail).getByTestId("sc-review-check"),
      slot.getByTestId("sc-annotation-check"),
      within(slot.getByTestId("thread-tab")).getByTestId("sc-finding-check"),
    ].map(checked),
  ).toEqual(["true", "true", "true"]);
  await waitFor(() => expect(server.state.selected).toEqual([finding(1, 2).id]));

  // The server's read stays the truth: it agrees, so nothing flips back.
  await slot.experimental_invalidateRpc([reviewTag(KEY)]);
  await waitFor(() =>
    expect(
      [
        within(rail).getByTestId("sc-review-check"),
        slot.getByTestId("sc-annotation-check"),
        within(slot.getByTestId("thread-tab")).getByTestId("sc-finding-check"),
      ].map(checked),
    ).toEqual(["true", "true", "true"]),
  );

  // And back from the annotation.
  fireEvent.click(slot.getByTestId("sc-annotation-check"));
  expect(checked(within(slot.getByTestId("thread-tab")).getByTestId("sc-finding-check"))).toBe(
    "false",
  );
  expect(checked(within(rail).getByTestId("sc-review-check"))).toBe("false");
});

test("the desktop review pager cycles through open rows without selecting them for Send", async () => {
  const server = reviewServer([
    finding(1, 2),
    { ...finding(2, 3), state: "resolved" },
    comment(3, 3),
  ]);
  const slot = render(server.handlers);
  const rail = within(await slot.findByTestId("sc-rail-review"));
  const next = await rail.findByRole("button", { name: "Next item" });
  const previous = rail.getByRole("button", { name: "Previous item" });
  const current = () =>
    rail.getAllByTestId("sc-review-row").find((el) => el.hasAttribute("aria-current"))?.dataset
      .item;
  const highlighted = () =>
    slot
      .getAllByTestId("sc-annotation")
      .filter((el) => el.getAttribute("aria-current") === "true")
      .map((el) => el.dataset.item);
  fireEvent.click(next);
  expect(current()).toBe(finding(1, 2).id);
  await waitFor(() => expect(highlighted()).toEqual([finding(1, 2).id]));
  fireEvent.click(next);
  expect(current()).toBe(comment(3, 3).id);
  expect(highlighted()).toEqual([comment(3, 3).id]);
  fireEvent.click(next);
  expect(current()).toBe(finding(1, 2).id);
  fireEvent.click(previous);
  expect(current()).toBe(comment(3, 3).id);
  expect(server.state.selected).toEqual([]);
  expect(server.sent).toEqual([]);
});

test("line choices keep both sides of replacements and resume at the next hunk", () => {
  const patch = makePatch(PATH) + "@@ -32,1 +33,1 @@\n-last\n+LAST\n";
  expect(commentLines(patch).map(({ side, number, text }) => [side, number, text])).toEqual([
    ["additions", 1, "one"],
    ["deletions", 2, "two"],
    ["additions", 2, "TWO"],
    ["additions", 3, "three"],
    ["additions", 4, "four"],
    ["deletions", 32, "last"],
    ["additions", 33, "LAST"],
  ]);
});

test.each([
  ["Old line 2", "LEFT", 0],
  ["Line 2", "RIGHT", 1],
] as const)("the line picker saves %s on the intended side", async (label, side, offset) => {
  const server = reviewServer([]);
  const slot = render(server.handlers);
  fireEvent.click(await slot.findByRole("button", { name: `Comment on a line in ${PATH}` }));
  const input = await slot.findByRole("combobox", { name: "Find line" });
  fireEvent.change(input, { target: { value: "missing text" } });
  expect(await slot.findByText("No matching lines in this diff.")).toBeTruthy();
  fireEvent.change(input, { target: { value: "two" } });
  expect(slot.getAllByRole("option")).toHaveLength(2);
  fireEvent.change(input, { target: { value: "2" } });
  if (offset === 1) fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(input, { key: "Enter" });
  const editor = await slot.findByTestId("sc-composer");
  expect(editor.textContent).toContain(label);
  fireEvent.change(within(editor).getByRole("textbox"), { target: { value: "Check this value." } });
  fireEvent.click(within(editor).getByRole("button", { name: "Add comment" }));
  await waitFor(() => expect(server.saved).toHaveLength(1));
  expect(server.saved[0]!.anchor).toMatchObject({ path: PATH, head: HEAD, side, line: 2 });
  expect(server.sent).toHaveLength(0);
});

test("typing in one comment composer redraws no line's annotations", async () => {
  const server = reviewServer([comment(1, 2), comment(2, 4)]);
  const slot = render(server.handlers);
  await waitFor(() => expect(slot.getAllByTestId("sc-annotation")).toHaveLength(2));
  const [first] = slot.getAllByTestId("sc-annotation");
  fireEvent.click(within(first!).getByTestId("sc-reply"));
  const box = await within(first!).findByRole("textbox", { name: "Reply" });

  const renders = new Map<string, number>();
  annotationProbe.onRender = (key) => renders.set(key, (renders.get(key) ?? 0) + 1);
  for (const text of ["K", "Ke", "Key", "Key it by account"])
    fireEvent.change(box, { target: { value: text } });
  expect((box as HTMLTextAreaElement).value).toBe("Key it by account");
  // Neither the composer's own line nor its sibling drew again: the text lives in the composer.
  expect(renders.get("additions:2") ?? 0).toBe(0);
  expect(renders.get("additions:4") ?? 0).toBe(0);

  // The probe does count: checking the first item redraws its line, and only its line.
  fireEvent.click(within(first!).getByTestId("sc-annotation-check"));
  expect(renders.get("additions:2") ?? 0).toBeGreaterThan(0);
  expect(renders.get("additions:4") ?? 0).toBe(0);
  // The composer kept its text through that redraw.
  expect(
    (within(first!).getByRole("textbox", { name: "Reply" }) as HTMLTextAreaElement).value,
  ).toBe("Key it by account");
});

test("a reply is saved once under its client id, shows as Pending, and can be deleted", async () => {
  const server = reviewServer([comment(1, 2)]);
  const slot = render(server.handlers);
  const annotation = await slot.findByTestId("sc-annotation");
  fireEvent.click(within(annotation).getByTestId("sc-reply"));
  const box = await within(annotation).findByRole("textbox", { name: "Reply" });
  fireEvent.change(box, { target: { value: "Key it by account and repo." } });
  fireEvent.click(within(annotation).getByRole("button", { name: "Add reply" }));

  const draft = await within(slot.getByTestId("sc-annotation")).findByTestId("sc-draft");
  expect(draft.textContent).toContain("Pending");
  expect(draft.textContent).toContain("Key it by account and repo.");
  expect(server.saved).toHaveLength(1);
  expect(server.saved[0]).toMatchObject({
    body: "Key it by account and repo.",
    replyTo: comment(1, 2).id,
    // A local change with no pull request: the anchor names the head the diff shows.
    anchor: { path: PATH, line: 2, side: "RIGHT", head: HEAD },
  });
  expect(draft.getAttribute("data-draft")).toBe(server.saved[0]!.id);

  fireEvent.click(within(draft).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(slot.queryByTestId("sc-draft")).toBeNull());
  expect(server.state.drafts).toEqual([]);
});

test("Review with bb starts a review and says so", async () => {
  const server = reviewServer([]);
  const slot = render(server.handlers);
  const start = await slot.findByTestId("sc-review-start");
  expect(start.textContent).toBe("Review with bb");
  await act(async () => {
    fireEvent.click(start);
  });
  expect(await slot.findByText("Review started")).toBeTruthy();
});

test("on a branch named by its checkout's path that no thread works in, Review with bb is off and says why", async () => {
  const key = pathChangeKey({ hostId: "host-a", path: "/work/dotfiles", branch: "scott/local" });
  const why = noThreadIn("/work/dotfiles");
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
    DETAIL,
    () => <ReviewPanel subPath={reviewPath({ key })} />,
  );
  const start = (await slot.findByTestId("sc-review-start")) as HTMLButtonElement;
  await waitFor(() => expect(start.disabled).toBe(true));
  expect(slot.getByTestId("sc-review-run").textContent).toContain(
    "Needs a thread in this checkout",
  );
  expect(await reasonOf(start)).toBe(why);
});

test("once a thread works in the checkout, Review with bb points at the thread's review", async () => {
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
  const start = (await slot.findByTestId("sc-review-start")) as HTMLButtonElement;
  await waitFor(() => expect(start.disabled).toBe(true));
  expect(slot.getByTestId("sc-review-run").textContent).toContain("Runs on the thread's review");
  expect(await reasonOf(start)).toBe(why);
  // The guide's line gives the reason as it is, not as a failure to write one.
  expect((await slot.findByTestId("sc-guide-status")).textContent).toBe(
    `${why} Files stay in path order.`,
  );
});

test("a handed-over branch review keeps Review with bb off while its guide is still loading", async () => {
  const key = pathChangeKey({ hostId: "host-a", path: "/srv/dotfiles", branch: "scott/zsh" });
  const slot = render(
    { ...reviewServer([]).handlers, guideForChange: () => new Promise(() => undefined) },
    { ...DETAIL, listed: changeKeySchema.parse("local:host-a:/srv/dotfiles/.git:scott/zsh") },
    () => <ReviewPanel subPath={reviewPath({ key })} />,
  );
  const start = (await slot.findByTestId("sc-review-start")) as HTMLButtonElement;
  expect(start.disabled).toBe(true);
  expect(slot.getByTestId("sc-review-run").textContent).toContain("Runs on the thread's review");
  expect(await reasonOf(start)).toBe(reviewedByThreadIn("/srv/dotfiles"));
});

test("on a phone, a branch review a thread now works on links to that thread's review", async () => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
  const listed = changeKeySchema.parse("local:host-a:/srv/dotfiles/.git:scott/zsh");
  const gone: unknown[] = [];
  function Phone() {
    const host = useMemo(() => ({ go: (target: unknown) => gone.push(target) }), []);
    return (
      <ReviewHostContext.Provider value={host}>
        <ReviewPanel subPath={reviewPath({ key: KEY })} />
      </ReviewHostContext.Provider>
    );
  }
  const slot = render(reviewServer([]).handlers, { ...DETAIL, listed }, Phone);
  const header = await slot.findByTestId("sc-phone-header");
  const notice = within(header).getByTestId("sc-review-handed-over");
  fireEvent.click(within(notice).getByRole("button", { name: "Open its review" }));
  expect(gone).toEqual([{ key: listed }]);
});

test("an outdated item whose line this diff does not show is listed at the top of its file", async () => {
  const moved: ReviewItem = {
    ...finding(3, 9),
    state: "outdated",
    anchor: { path: PATH, line: 9, startLine: null, side: "RIGHT", head: "0ld0000" },
  };
  const server = reviewServer([finding(1, 2), moved]);
  const slot = render(server.handlers);
  await waitFor(() => expect(slot.getAllByTestId("sc-annotation")).toHaveLength(2));
  const top = slot
    .getAllByTestId("sc-line-thread")
    .find((thread) => thread.dataset.line === "file");
  expect(top).toBeTruthy();
  expect(within(top!).getByTestId("sc-annotation").dataset.item).toBe(moved.id);
  expect(top!.textContent).toContain("Outdated");
  // It sits above the diff; the current item sits under its line inside it.
  const diff = slot.getByTestId("sc-patch").querySelector("diffs-container");
  expect(diff?.contains(top!)).toBe(false);
  const onLine = slot
    .getAllByTestId("sc-line-thread")
    .find((thread) => thread.dataset.line === "additions:2");
  expect(diff?.contains(onLine!)).toBe(true);
});

test("the lines a patch shows, by side, with their unified row", () => {
  const { rows } = patchLines(PATCH);
  expect([...rows]).toEqual([
    ["deletions:1", 1],
    ["additions:1", 1],
    ["deletions:2", 2],
    ["additions:2", 3],
    ["additions:3", 4],
    ["deletions:3", 5],
    ["additions:4", 5],
  ]);
});

// ── Sending ────────────────────────────────────────────────────────────

const PR_DETAIL: ChangeDetail = {
  ...DETAIL,
  row: { ...ROW, repo: "smsunarto/bb-plugins", number: 482, state: "draft", url: null },
};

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

test("the tray lists what was checked in the rail, an annotation and the thread card, from one entry", async () => {
  const server = reviewServer([finding(1, 2), finding(2, 3), finding(3, 4)]);
  const slot = render(server.handlers);
  const rail = await slot.findByTestId("sc-rail-review");
  await waitFor(() => expect(slot.getAllByTestId("sc-annotation")).toHaveLength(3));
  const card = slot.getByTestId("thread-tab");

  fireEvent.click(within(rail).getAllByTestId("sc-review-check")[0]!);
  fireEvent.click(
    within(slot.getAllByTestId("sc-annotation")[1]!).getByTestId("sc-annotation-check"),
  );
  fireEvent.click(within(card).getAllByTestId("sc-finding-check")[2]!);

  const send = slot.getByTestId("sc-send");
  expect(send.textContent).toBe("Send 3 to agent");
  fireEvent.click(send);
  const tray = await slot.findByTestId("sc-tray");
  expect(
    within(tray)
      .getAllByTestId("sc-tray-item")
      .map((row) => row.dataset.item),
  ).toEqual([finding(1, 2).id, finding(2, 3).id, finding(3, 4).id]);
  // The thread on this branch is the default target, once the server lists it.
  await waitFor(() =>
    expect(within(tray).getByTestId("sc-tray-recipient").textContent).toBe("Source control core"),
  );

  // Remove unchecks it everywhere.
  fireEvent.click(within(within(tray).getAllByTestId("sc-tray-item")[1]!).getByText("Remove"));
  expect(checked(within(card).getAllByTestId("sc-finding-check")[1]!)).toBe("false");
  expect(slot.getByTestId("sc-send").textContent).toBe("Send 2 to agent");

  fireEvent.click(within(tray).getByTestId("sc-tray-send"));
  await waitFor(() => expect(server.sent).toHaveLength(1));
  expect(server.sent[0]).toMatchObject({
    head: HEAD,
    itemIds: [finding(1, 2).id, finding(3, 4).id],
    destination: "agent",
    target: { kind: "thread", threadId: "thread-a" },
  });
  // Sent: the pill says what the agent is doing, and the rail rows show progress.
  await slot.experimental_invalidateRpc([reviewTag(KEY)]);
  await waitFor(() =>
    expect(slot.getByTestId("sc-batch-pill").textContent).toContain("Agent working on 2"),
  );
  expect(within(rail).getAllByTestId("sc-review-fixing")).toHaveLength(2);
});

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
  const rail = await slot.findByTestId("sc-rail-review");
  fireEvent.click(within(rail).getAllByTestId("sc-review-check")[0]!);
  fireEvent.click(slot.getByTestId("sc-send"));
  await slot.findByTestId("sc-tray");
  await waitFor(() => expect(asked).toEqual([{ key: KEY, opener: "thread-opener" }]));
});

test("the tray's thread list says why each thread is offered, and picks the first one offered", async () => {
  const server = reviewServer([finding(1, 2)]);
  const slot = render({
    ...server.handlers,
    agentTargets: () => ({
      targets: [
        { threadId: "thread-c", title: "Earlier batch", status: "idle", relation: null },
        { threadId: "thread-d", title: "Dotfiles lane", status: "idle", relation: "checkout" },
        { threadId: "thread-a", title: "Beside the review", status: "idle", relation: "opener" },
      ],
    }),
  });
  const rail = await slot.findByTestId("sc-rail-review");
  fireEvent.click(within(rail).getAllByTestId("sc-review-check")[0]!);
  fireEvent.click(slot.getByTestId("sc-send"));
  const tray = await slot.findByTestId("sc-tray");
  await waitFor(() =>
    expect(within(tray).getByTestId("sc-tray-recipient").textContent).toBe("Dotfiles lane"),
  );
  fireEvent.click(within(tray).getByTestId("sc-tray-change-thread"));
  const rows = within(within(tray).getByTestId("sc-tray-targets")).getAllByRole("button");
  expect(rows.map((each) => each.textContent)).toEqual([
    "Earlier batch",
    "Dotfiles laneIn this checkout",
    "Beside the reviewThis thread",
    "+New thread in this project",
  ]);
  expect(rows[1]!.getAttribute("aria-current")).toBe("true");
  expect(within(tray).queryByTestId("sc-tray-send")).toBeNull();
  fireEvent.click(within(tray).getByRole("button", { name: "Cancel" }));
  expect(within(tray).getByTestId("sc-tray-recipient").textContent).toBe("Dotfiles lane");
  expect(within(tray).getByTestId("sc-tray-send").textContent).toBe("Send 1");
  fireEvent.click(within(tray).getByTestId("sc-tray-change-thread"));
  fireEvent.click(within(tray).getByRole("button", { name: "Earlier batch" }));
  await waitFor(() =>
    expect(within(tray).getByTestId("sc-tray-recipient").textContent).toBe("Earlier batch"),
  );
  expect(server.sent).toHaveLength(0);
});

test("a Change bb can't show says why, and Try again reads it now", async () => {
  const refreshed: unknown[] = [];
  const slot = render(
    {
      ...reviewServer([]).handlers,
      refreshChange: (input) => {
        refreshed.push(input);
        return { ok: true as const };
      },
    },
    {
      state: "missing",
      problem: { kind: "unavailable", detail: "scott/local is not a branch here." },
    },
    () => <ReviewPanel subPath={reviewPath({ key: KEY })} />,
  );
  const missing = await slot.findByTestId("sc-review-missing");
  expect(missing.textContent).toContain("scott/local is not a branch here.");
  // No thread's checkout moved: the reason is said as it is.
  expect(missing.textContent).not.toContain("checkout moved");
  fireEvent.click(within(missing).getByTestId("sc-review-missing-retry"));
  await waitFor(() => expect(refreshed).toEqual([{ key: KEY }]));
});

/** The reason a disabled control gives a keyboard reader: its tooltip, once the span around it takes focus. */
async function reasonOf(control: HTMLElement): Promise<string | null> {
  fireEvent.keyDown(document, { key: "Tab" });
  act(() => control.parentElement!.focus());
  return waitFor(() => {
    const tip = control.parentElement!.getAttribute("aria-describedby");
    const text = document.getElementById(tip ?? "")?.textContent;
    if (!text) throw new Error("no tooltip");
    return text;
  });
}

test("the destination toggle changes the send label; GitHub is off with a reason without a pull request", async () => {
  const local = render(reviewServer([finding(1, 2)]).handlers);
  const github = await local.findByTestId("sc-destination-github");
  expect((github as HTMLButtonElement).disabled).toBe(true);
  expect(await reasonOf(github)).toBe("This change has no pull request on GitHub yet.");
  cleanup();

  const server = reviewServer([finding(1, 2)], { selected: [finding(1, 2).id] });
  const slot = render(server.handlers, PR_DETAIL);
  const toggle = await slot.findByTestId("sc-destination-github");
  await waitFor(() => expect(slot.getByTestId("sc-send").textContent).toBe("Send 1 to agent"));
  fireEvent.click(slot.getByTestId("sc-send"));
  expect((await slot.findByTestId("sc-tray-send")).textContent).toBe("Send 1");
  fireEvent.click(toggle);
  expect(slot.getByTestId("sc-send").textContent).toBe("Submit to GitHub");
  expect(slot.getByTestId("sc-tray-send").textContent).toBe("Submit 1");
  await waitFor(() => expect(server.state.tray.destination).toBe("github"));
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

test("Dismiss takes a bb finding out of the rail, the diff and the card at once", async () => {
  const server = reviewServer([finding(1, 2), finding(2, 4)]);
  const slot = render(server.handlers);
  await waitFor(() => expect(slot.getAllByTestId("sc-annotation")).toHaveLength(2));
  fireEvent.click(within(slot.getAllByTestId("sc-annotation")[0]!).getByTestId("sc-dismiss"));
  expect(slot.getAllByTestId("sc-annotation")).toHaveLength(1);
  expect(within(slot.getByTestId("thread-tab")).getAllByTestId("sc-finding")).toHaveLength(1);
  await waitFor(() =>
    expect(server.state.items.map((item) => item.id)).toEqual([finding(2, 4).id]),
  );
});

test("drafts and composers name the reader by their GitHub login", async () => {
  const server = reviewServer([comment(1, 2)], {
    viewer: { login: "smsunarto", avatarUrl: null },
  });
  const slot = render(server.handlers);
  const annotation = await slot.findByTestId("sc-annotation");
  fireEvent.click(within(annotation).getByTestId("sc-reply"));
  await waitFor(() =>
    expect(within(annotation).getByTestId("sc-me").textContent).toBe("smsunarto"),
  );
});

test("the thread card shows the top five in the rail's order, then Show all", async () => {
  const items = [1, 2, 3, 4, 5, 6, 7].map((n) => finding(n, 2));
  const slot = render(reviewServer(items).handlers);
  const card = slot.getByTestId("thread-tab");
  await waitFor(() => expect(within(card).getAllByTestId("sc-finding")).toHaveLength(5));
  // P0 first: finding 1 is the only P0.
  expect(within(card).getAllByTestId("sc-finding")[0]!.dataset.item).toBe(finding(1, 2).id);
  const more = within(card).getByTestId("sc-findings-more");
  expect(more.textContent).toBe("Show all 7");
  fireEvent.click(more);
  expect(within(card).getAllByTestId("sc-finding")).toHaveLength(7);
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

test("the chat card reserves its space while the change loads", async () => {
  const slot = renderCard({ changeDetail: () => new Promise(() => {}) });
  expect(await slot.findByTestId("sc-card-loading")).toBeTruthy();
});

test("the chat card says when it could not read the change, and tries again", async () => {
  let calls = 0;
  const slot = renderCard({
    changeDetail: () => {
      calls += 1;
      throw new Error("The server is unreachable.");
    },
  });
  const failed = await slot.findByTestId("sc-card-failed", {}, { timeout: 4000 });
  expect(failed.textContent).toContain("The server is unreachable.");
  const before = calls;
  fireEvent.click(within(failed).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(calls).toBeGreaterThan(before));
});

test("the chat card keeps the last read while offline and says so", async () => {
  const slot = renderCard({
    changeDetail: ({ keys }) => Object.fromEntries(keys.map((key) => [key, DETAIL])),
  });
  expect((await slot.findByTestId("sc-card")).textContent).toContain("A local change");
  expect(slot.queryByTestId("sc-card-stale")).toBeNull();
  await slot.setRealtimeConnectionState("reconnecting");
  expect((await slot.findByTestId("sc-card-stale")).textContent).toContain("Offline.");
  expect(slot.getByTestId("sc-card").textContent).toContain("Finding 1");
});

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

test("the chat card says when the change moved past the revision it was shared at", async () => {
  const slot = renderCard(
    { changeDetail: ({ keys }) => Object.fromEntries(keys.map((key) => [key, DETAIL])) },
    { key: encodeURIComponent(KEY), revision: "abc1234" },
  );
  expect((await slot.findByTestId("sc-card-moved")).textContent).toContain("abc1234");
});

test("the chat card refuses a key it cannot read", () => {
  const slot = renderCard({}, { key: "%E0%A4%A" });
  expect(slot.getByTestId("sc-card-invalid")).toBeTruthy();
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

test("Escape with the tray open closes the tray and goes no further", async () => {
  const server = reviewServer([finding(1, 2)]);
  const slot = render(server.handlers);
  const rail = await slot.findByTestId("sc-rail-review");
  fireEvent.click(within(rail).getAllByTestId("sc-review-check")[0]!);
  const send = slot.getByTestId("sc-send");
  fireEvent.click(send);
  await slot.findByTestId("sc-tray");
  let reachedPage = 0;
  // bb leaves the page on an Escape no overlay handled: one not marked defaultPrevented.
  const onPage = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !event.defaultPrevented) reachedPage += 1;
  };
  document.addEventListener("keydown", onPage);
  try {
    fireEvent.keyDown(send, { key: "Escape" });
  } finally {
    document.removeEventListener("keydown", onPage);
  }
  expect(send.getAttribute("aria-expanded")).toBe("false");
  await waitFor(() => expect(slot.queryByTestId("sc-tray")).toBeNull());
  expect(reachedPage).toBe(0);
});

test("two checks one after another both stay checked, before and after the server answers", async () => {
  const server = reviewServer([finding(1, 2), finding(2, 3)]);
  const slot = render(server.handlers);
  const boxes = () => within(slot.getByTestId("thread-tab")).getAllByTestId("sc-finding-check");
  await waitFor(() => expect(boxes()).toHaveLength(2));
  fireEvent.click(boxes()[0]!);
  await waitFor(() => expect(server.state.selected).toHaveLength(1));
  await slot.experimental_invalidateRpc([reviewTag(KEY)]);
  fireEvent.click(boxes()[1]!);
  expect(boxes().map(checked)).toEqual(["true", "true"]);
  await waitFor(() => expect(server.state.selected).toHaveLength(2));
  await slot.experimental_invalidateRpc([reviewTag(KEY)]);
  await waitFor(() => expect(boxes().map(checked)).toEqual(["true", "true"]));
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

test("two comments one after another both stay, before and after the server answers", async () => {
  const page = pushingServer([comment(1, 2), comment(2, 4)]);
  await page.closed(await page.reply(0, "First."));
  await page.pushed();
  await page.closed(await page.reply(1, "Second."));
  expect(page.shown()).toEqual(["First.", "Second."]);
  await page.pushed();
  await waitFor(() => expect(page.shown()).toEqual(["First.", "Second."]));
  expect(page.server.state.drafts.map((draft) => draft.body)).toEqual(["First.", "Second."]);

  // Once the reads agree, they are the truth: a draft gone from the server goes from the page.
  page.server.state.drafts = page.server.state.drafts.slice(1);
  await page.slot.experimental_invalidateRpc([reviewTag(KEY)]);
  await waitFor(() => expect(page.shown()).toEqual(["Second."]));
});

test("two dismissals one after another both stay gone, before and after the server answers", async () => {
  const server = reviewServer([finding(1, 2), finding(2, 3), finding(3, 4)]);
  const { dismissItem } = server.handlers as Required<Handlers>;
  let pushed: Promise<void> = Promise.resolve();
  const slot = render({
    ...server.handlers,
    dismissItem: (input) => {
      const answer = dismissItem(input);
      pushed = slot.experimental_invalidateRpc([reviewTag(KEY)]);
      return answer;
    },
  });
  const dismissFirst = async () => {
    const [first] = await slot.findAllByTestId("sc-dismiss");
    fireEvent.click(first!);
  };
  await dismissFirst();
  await waitFor(() => expect(server.state.items).toHaveLength(2));
  await pushed;
  await dismissFirst();
  await waitFor(() => expect(server.state.items).toHaveLength(1));
  await pushed;
  await waitFor(() => expect(slot.getAllByTestId("sc-annotation")).toHaveLength(1));
  // Still one once every read has answered.
  await slot.experimental_invalidateRpc([reviewTag(KEY)]);
  expect(slot.getAllByTestId("sc-annotation")).toHaveLength(1);
});

test("an edit or a delete followed by a new comment keeps both writes", async () => {
  const page = pushingServer([comment(1, 2), comment(2, 4)]);
  await page.closed(await page.reply(0, "First."));
  await page.closed(await page.reply(1, "Second."));
  await page.pushed();

  const [first] = page.slot.getAllByTestId("sc-draft");
  fireEvent.click(within(first!).getByRole("button", { name: "Edit" }));
  const box = await page.slot.findByRole("textbox", { name: "Reply" });
  fireEvent.change(box, { target: { value: "First, edited." } });
  fireEvent.click(page.slot.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(page.slot.queryByRole("textbox")).toBeNull());
  await page.closed(await page.reply(1, "Third."));
  await page.pushed();
  await waitFor(() => expect(page.shown()).toEqual(["First, edited.", "Second.", "Third."]));

  const second = page.slot.getAllByTestId("sc-draft")[1]!;
  fireEvent.click(within(second).getByRole("button", { name: "Delete" }));
  await page.closed(await page.reply(0, "Fourth."));
  await page.pushed();
  await waitFor(() => expect(page.shown()).toEqual(["First, edited.", "Fourth.", "Third."]));
  expect(page.server.state.drafts.map((draft) => draft.body)).toEqual([
    "First, edited.",
    "Third.",
    "Fourth.",
  ]);
});

test("a comment the server refuses leaves the page and says why; the earlier one stays", async () => {
  const page = pushingServer([comment(1, 2), comment(2, 4)]);
  await page.closed(await page.reply(0, "First."));
  await page.pushed();
  page.failNext();
  const annotation = await page.reply(1, "Refused.");
  expect(await within(annotation).findByRole("alert")).toBeTruthy();
  expect(page.shown()).toEqual(["First."]);
});

test("a sent comment shows the agent's answer under it, and can be answered back or dismissed", async () => {
  const sent: ReviewItem = {
    ...finding(1, 2),
    id: "you:d-1",
    origin: { kind: "reader", author: null, threadId: "thread-a" },
    priority: null,
    title: null,
    body: "What is worldState?",
    replies: [
      {
        id: "agent:thread-a:1",
        author: "Agent",
        body: "The store every system reads.",
        createdAt: new Date().toISOString(),
        url: null,
        threadId: "thread-a",
      },
    ],
  };
  const server = reviewServer([sent]);
  const slot = render(server.handlers);
  const annotation = await slot.findByTestId("sc-annotation");
  expect(annotation.textContent).toContain("What is worldState?");
  const answer = within(annotation).getByTestId("sc-reply-row");
  expect(answer.hasAttribute("data-agent")).toBe(true);
  expect(answer.textContent).toContain("The store every system reads.");
  expect(within(annotation).getByTestId("sc-reply")).toBeTruthy();
  expect(within(annotation).getByTestId("sc-dismiss")).toBeTruthy();
  // The rail lists it under the reader's own group.
  expect(slot.getByText("Your comments")).toBeTruthy();
});

test("the rail lists the reader's drafts and sent comments in one group, marked Pending and Sent", async () => {
  const sent: ReviewItem = {
    ...finding(1, 2),
    id: "you:d-1",
    origin: { kind: "reader", author: null, threadId: "thread-a" },
    priority: null,
    title: null,
    body: "What is worldState?",
  };
  const draft = makeDraft({ id: "d-2", body: "Not sent yet." });
  const server = reviewServer([sent], { drafts: [draft] });
  const slot = render(server.handlers);
  const rail = await slot.findByTestId("sc-rail-review");
  const group = await within(rail).findByTestId("sc-review-drafts");
  const headers = within(rail)
    .getAllByTestId("sc-review-group")
    .filter((header) => header.dataset.group === "you");
  expect(headers).toHaveLength(1);
  expect(headers[0]!.textContent).toContain("Your comments2");
  expect(within(group).getByTestId("sc-review-draft").textContent).toContain("Pending");
  expect(within(group).getByTestId("sc-review-row").dataset.item).toBe("you:d-1");
  expect(within(group).getByTestId("sc-review-sent").textContent).toBe("Sent");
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

test.each([
  { name: "Next item", first: "1 of 2", second: "2 of 2" },
  { name: "Previous item", first: "2 of 2", second: "1 of 2" },
])(
  "$name keeps focus when the pager opens Files from Conversation",
  async ({ name, first, second }) => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    const slot = render(reviewServer([finding(1, 2), finding(2, 3)]).handlers, DETAIL, PhoneReview);
    fireEvent.keyDown(await slot.findByRole("tab", { name: "Conversation" }), { key: "Enter" });
    expect(slot.getByRole("tab", { name: "Conversation" }).getAttribute("aria-selected")).toBe(
      "true",
    );

    const step = await slot.findByRole("button", { name });
    step.focus();
    fireEvent.click(step);
    await slot.findByTestId("sc-files");
    const replacement = slot.getByRole("button", { name });
    expect(document.activeElement).toBe(replacement);
    expect(slot.getByTestId("sc-review-bar-position").textContent).toBe(first);
    fireEvent.click(replacement);
    expect(slot.getByTestId("sc-review-bar-position").textContent).toBe(second);
  },
);
test("a pill retry rejection remains visible after a tab change", async () => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
  const server = reviewServer([finding(1, 2)], { batches: [failedBatch()] });
  let rejectRequest: (reason: Error) => void = () => {
    throw Error("no request");
  };
  let started = false;
  const slot = render(
    {
      ...server.handlers,
      sendBatch: () =>
        new Promise<BatchView>((_, reject) => {
          started = true;
          rejectRequest = reject;
        }),
    },
    DETAIL,
    PhoneReview,
  );
  const pill = await slot.findByTestId("sc-review-bar");
  fireEvent.click(within(pill).getByTestId("sc-batch-retry"));
  await waitFor(() => expect(started).toBe(true));
  fireEvent.keyDown(slot.getByRole("tab", { name: "Conversation" }), { key: "Enter" });
  expect(slot.getByRole("tab", { name: "Conversation" }).getAttribute("aria-selected")).toBe(
    "true",
  );
  await act(async () => rejectRequest(Error("retry disconnected")));
  await waitFor(() =>
    expect(within(slot.getByTestId("sc-review-bar")).getByRole("alert").textContent).toContain(
      "retry disconnected",
    ),
  );
});

test("an in-flight tray send retains its request and error across tabs", async () => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
  const item = finding(1, 2);
  const server = reviewServer([item], { selected: [item.id] });
  const attempts: BatchInput[] = [];
  let rejectRequest: (reason: Error) => void = () => {
    throw new Error("Send did not start");
  };
  const slot = render(
    {
      ...server.handlers,
      sendBatch: ({ batch }) => {
        attempts.push(batch);
        return new Promise<BatchView>((_, reject) => {
          rejectRequest = reject;
        });
      },
    },
    DETAIL,
    PhoneReview,
  );
  fireEvent.click(await slot.findByRole("button", { name: "Send 1" }));
  const initialSubmit = await slot.findByTestId("sc-tray-send");
  await waitFor(() => expect(initialSubmit.hasAttribute("disabled")).toBe(false));
  fireEvent.click(initialSubmit);
  await waitFor(() => expect(attempts).toHaveLength(1));

  fireEvent.keyDown(slot.getByRole("tab", { name: "Conversation" }), { key: "Enter" });
  expect(slot.getByRole("tab", { name: "Conversation" }).getAttribute("aria-selected")).toBe(
    "true",
  );
  const submit = slot.getByRole("button", { name: "Sending…" });
  expect(submit.hasAttribute("disabled")).toBe(true);
  await act(async () => rejectRequest(new Error("send disconnected")));
  expect((await slot.findByRole("alert")).textContent).toContain("send disconnected");

  fireEvent.click(slot.getByTestId("sc-tray-send"));
  await waitFor(() => expect(attempts).toHaveLength(2));
  expect(attempts[1]).toEqual(attempts[0]);
  await act(async () => rejectRequest(new Error("send disconnected again")));
});

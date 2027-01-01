// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import MarkdownIt from "markdown-it";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  deferred,
  makeChangeDetail,
  makeChangeFile,
  makeChangeReview,
  makeChangeRow,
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
import { EMPTY_GUIDE_VIEW, type Guide, type GuideView } from "../../core/guide.ts";
import { changeKeySchema, guideTag, type ChangeKey } from "../../core/ids.ts";
import type { ReviewItem } from "../../core/items.ts";
import { reviewPath, type ChangeDetail, type ChangeFile } from "../../core/review.ts";
import { ReviewPanel } from "../review-entry.tsx";

installJsdomShims();

const KEY: ChangeKey = changeKeySchema.parse("local:host-a:/work/.git:scott/guided");
const HEAD = "c0ffee1";
const blob = (n: number) => String(n).repeat(40);

const ROW = makeChangeRow({
  key: KEY,
  title: "Route gh through the checkout host",
  branch: "scott/guided",
  number: 482,
  state: "draft",
  hostId: "host-a",
  line: "Draft",
});

const detail = (head = HEAD, files = 3): ChangeDetail =>
  makeChangeDetail({
    row: ROW,
    head,
    files,
    additions: 6,
    deletions: 3,
    revision: { head, base: "b0", source: { kind: "host", hostId: "host-a", path: "/work" } },
    status: { label: "Draft", tone: "draft", number: 482, noPullRequest: false },
  });

const file = (path: string, n: number | undefined): ChangeFile =>
  makeChangeFile(path, n === undefined ? {} : { blob: blob(n) });

const FILES = [file("src/a.ts", 1), file("src/b.ts", 2), file("src/c.ts", 3)];

const comment = (path: string): ReviewItem =>
  makeReviewItem({
    id: `gh:${path}`,
    origin: { kind: "forge", author: "mira", bot: false, slopcop: false },
    priority: null,
    title: null,
    body: "Why here?",
    anchor: { path, line: 2, startLine: null, side: "RIGHT", head: HEAD },
  });

const review = (items: ReviewItem[] = []) => makeChangeReview({ items });

/** c first, then b, then a: the reverse of the derived order. */
function guideFor(revision: string): Guide {
  return {
    changeKey: KEY,
    revision,
    summary: "The risk is in the host client.",
    groups: [
      {
        id: "client",
        title: "Move the gh client to the host entry",
        intro: "Read c.ts first.",
        files: [
          { path: "src/c.ts", blob: blob(3), note: "The client itself" },
          { path: "src/b.ts", blob: blob(2), note: null },
        ],
      },
      {
        id: "rest",
        title: "Callers",
        intro: "",
        files: [{ path: "src/a.ts", blob: blob(1), note: null }],
      },
    ],
  };
}

type Server = {
  guide: GuideView;
  files: ChangeFile[];
  head: string;
  items: ReviewItem[];
  description?: string;
  guideRead?: Handlers["guideForChange"];
  /** What "Try again" answers; the guide read moves on only when the test says. */
  rewrite?: () => GuideView;
};

function handlers(server: Server): Partial<Handlers> {
  return {
    changeDetail: ({ keys }) => mapKeys(keys, detail(server.head, server.files.length)),
    checksForChange: ({ keys }) => mapKeys(keys, { read: null, problem: null }),
    changeFiles: () => ({ ok: true as const, files: server.files, more: false }),
    changePatches: ({ paths }) => ({
      ok: true as const,
      value: { files: paths.map((path) => makeFilePatch(path, makePatch(path))) },
    }),
    reviewForChange: ({ keys }) => mapKeys(keys, review(server.items)),
    guideForChange:
      server.guideRead ?? (({ keys }) => mapKeys(keys, () => structuredClone(server.guide))),
    openGuide: () => server.guide,
    rewriteGuide: () => {
      if (server.rewrite) return server.rewrite();
      server.guide = { ...server.guide, state: "running", phase: "writing", problem: null };
      return server.guide;
    },
    setViewed: ({ path, blob: at, viewed }) => {
      const rest = server.guide.viewed.filter((mark) => mark.path !== path);
      server.guide = { ...server.guide, viewed: viewed ? [...rest, { path, blob: at }] : rest };
      return { ok: true as const };
    },
    changeConversation: () => ({
      ok: true as const,
      readAt: Date.now(),
      stale: null,
      description: {
        author: { login: "scott", avatarUrl: null },
        body: server.description ?? "",
        createdAt: new Date().toISOString(),
        url: "https://github.com/o/r/pull/482",
      },
      items: [],
    }),
    agentTargets: () => ({ targets: [] }),
  };
}

const render = (server: Server, component: () => React.ReactNode = Guided) =>
  renderSourceControl(component, {}, handlers(server));

/** The label the callout's button shows: its accessible name, from the one visible cell. */
const label = (button: HTMLElement) =>
  [...button.querySelectorAll("span.col-start-1")]
    .filter((cell) => !cell.classList.contains("invisible"))
    .map((cell) => cell.textContent)
    .join("");

function Guided() {
  return <PageWithDetails subPath={reviewPath({ key: KEY, tab: "overview" })} />;
}

const order = (root: HTMLElement) =>
  within(root)
    .getAllByTestId("sc-file-card")
    .map((card) => card.getAttribute("data-path"));

const card = (root: HTMLElement, path: string) =>
  within(root)
    .getAllByTestId("sc-file-card")
    .find((element) => element.getAttribute("data-path") === path)!;

const server = (extra: Partial<Server> = {}): Server => ({
  guide: { ...EMPTY_GUIDE_VIEW, state: "running", phase: "writing", revision: HEAD },
  files: FILES,
  head: HEAD,
  items: [],
  ...extra,
});

const failedGuide = (detail: string, revision: string | null = HEAD): GuideView => ({
  ...EMPTY_GUIDE_VIEW,
  state: "failed",
  phase: "failed",
  revision,
  problem: { kind: "failed", site: "bb", detail },
});

const doneGuide = (revision: string, extra: Partial<GuideView> = {}): GuideView => ({
  ...EMPTY_GUIDE_VIEW,
  state: "done",
  phase: "done",
  revision,
  guide: guideFor(revision),
  ...extra,
});

const width = window.innerWidth;
beforeEach(resetReviewStores);
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
});

test("a long description starts clipped and opens in full", async () => {
  const slot = render(server({ description: "word ".repeat(400) }));
  const description = await slot.findByTestId("sc-description");
  const toggle = within(description).getByRole("button", { name: "Show full description" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  expect(
    within(description).getByRole("button", { name: "Show less" }).getAttribute("aria-expanded"),
  ).toBe("true");
});

test("the description's GitHub images load through the plugin's image route; others keep their URL", async () => {
  const github = changeKeySchema.parse("gh:o/r:o:scott/guided");
  const upload = "https://github.com/user-attachments/assets/0993b262-b0ae-4631-b40a-65c93ae1420c";
  const committed = "https://github.com/o/r/blob/scott/guided/docs/Screenshot_(1).png?raw=true";
  const badge = "https://img.shields.io/badge/x-y-green";
  const slot = render(
    server({
      description: [
        `![shot](${upload})`,
        `<img width="300" alt="html" src="${upload}">`,
        `![committed](${committed})`,
        `![badge](${badge})`,
        "```md",
        `![in code](${upload})`,
        "```",
      ].join("\n\n"),
    }),
    () => <ReviewPanel subPath={reviewPath({ key: github, tab: "overview" })} />,
  );
  const description = await slot.findByTestId("sc-description");
  // bb's test Markdown prints its content; render it as Markdown to see the images a reader gets.
  const page = document.createElement("div");
  page.innerHTML = new MarkdownIt({ html: true }).render(
    within(description).getByTestId("bb-markdown").textContent ?? "",
  );
  const images = [...page.querySelectorAll("img")].map((image) => {
    const url = new URL(image.getAttribute("src")!);
    return url.pathname === "/api/v1/plugins/source-control/http/pr-image"
      ? { routed: url.searchParams.get("src"), change: url.searchParams.get("change") }
      : { direct: url.href };
  });
  expect(images).toEqual([
    { routed: upload, change: github },
    { routed: upload, change: github },
    { routed: committed, change: github },
    { direct: badge },
  ]);
  expect(page.querySelector("code")?.textContent).toContain(`![in code](${upload})`);
});

function phone() {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
}

test("on a phone a guide for an earlier head shows what changed since and offers Regenerate guide", async () => {
  phone();
  const state = server({
    files: [file("src/a.ts", 1), file("src/b.ts", 9), file("src/c.ts", 3)],
    guide: {
      ...EMPTY_GUIDE_VIEW,
      state: "done",
      phase: "done",
      revision: "0dd0dd",
      guide: guideFor("0dd0dd"),
    },
  });
  const slot = render(state);
  const status = await slot.findByTestId("sc-guide-status");
  expect(within(status).getByRole("heading").textContent).toBe("This guide is out of date");
  expect(label(within(status).getByTestId("sc-guide-action"))).toBe("Regenerate guide");
  const groups = slot.getAllByTestId("sc-guide-group");
  expect(groups.map((group) => group.getAttribute("data-group"))).toEqual([
    "client",
    "rest",
    "changed-since-guide",
  ]);
  expect(groups[0]!.textContent).toContain("1 of 3 · read this first");
  expect(groups[2]!.textContent).toContain("Changed since the guide");
  expect(status.textContent).toContain("Files changed since then are listed at the end");
  fireEvent.click(within(status).getByTestId("sc-guide-action"));
  await waitFor(() =>
    expect(slot.inspection.rpcCalls.some((call) => call.method === "rewriteGuide")).toBe(true),
  );
});

test("opening a hidden comment from the review restores its file in the guide", async () => {
  const path = "src/calendar.ts";
  const slot = render(
    server({
      files: [file(path, 1), file("src/calendar.test.ts", 2)],
      items: [comment(path)],
    }),
  );
  const cards = await slot.findByTestId("sc-guided-cards");
  fireEvent.keyDown(slot.getByRole("button", { name: "Diff options" }), { key: "Enter" });
  const categories = within(await slot.findByTestId("sc-category-bar"));
  fireEvent.click(categories.getByText("Tests"));
  expect(order(cards)).toEqual(["src/calendar.test.ts"]);

  const row = within(await slot.findByTestId("sc-review-row"));
  fireEvent.click(row.getByRole("button"));
  await waitFor(() => expect(order(cards)).toContain(path));
  expect(card(cards, path).getAttribute("data-open")).toBe("true");
  expect(within(card(cards, path)).getByText("Why here?")).toBeTruthy();
});

/** The guide of `guideFor`, its first step's two files a step each. */
const threeSteps = () => {
  const guide = guideFor(HEAD);
  const [client, ...rest] = guide.groups;
  const [c, b] = client!.files;
  return server({
    guide: {
      ...EMPTY_GUIDE_VIEW,
      state: "done",
      phase: "done",
      revision: HEAD,
      guide: {
        ...guide,
        groups: [
          { ...client!, files: [c!] },
          { ...client!, id: "caller", title: "The first caller", files: [b!] },
          ...rest,
        ],
      },
    },
  });
};

test("the floating reading order says where the reader is, lists every step and goes to one", async () => {
  const slot = render(threeSteps());
  const order = await slot.findByTestId("sc-reading-order");
  // A press opens the list on the first step, or the one being read; arrows walk it.
  fireEvent.click(order);
  const list = await slot.findByTestId("sc-reading-order-list");
  const steps = within(list).getAllByTestId("sc-order-step");
  expect(steps.map((step) => step.title)).toEqual([
    "Move the gh client to the host entry",
    "The first caller",
    "Callers",
  ]);
  await waitFor(() => expect(list.contains(document.activeElement)).toBe(true));
  steps[0]!.focus();
  fireEvent.keyDown(steps[0]!, { key: "ArrowDown" });
  expect(document.activeElement).toBe(steps[1]);
  fireEvent.keyDown(steps[1]!, { key: "ArrowUp" });
  fireEvent.keyDown(steps[0]!, { key: "ArrowUp" });
  expect(document.activeElement).toBe(steps.at(-1));

  fireEvent.click(steps[1]!);
  await waitFor(() => expect(slot.queryByTestId("sc-reading-order-list")).toBeNull());
  expect(order.getAttribute("aria-label")).toBe("Reading order: step 2 of 3, The first caller");
});

/** jsdom has no PointerEvent: its events carry the pointer's type by hand. */
const pointerOn =
  (element: HTMLElement) => (type: "pointerover" | "pointerout", pointerType: string) => {
    const event = new MouseEvent(type, { bubbles: true, relatedTarget: document.body });
    Object.defineProperty(event, "pointerType", { value: pointerType });
    act(() => void element.dispatchEvent(event));
  };

test("arrows with a modifier are left alone, and Up with no step focused goes to the last", async () => {
  const slot = render(threeSteps());
  const order = await slot.findByTestId("sc-reading-order");
  pointerOn(order)("pointerover", "mouse");
  const list = await slot.findByTestId("sc-reading-order-list");
  const steps = within(list).getAllByTestId("sc-order-step");
  for (const held of ["altKey", "ctrlKey", "metaKey", "shiftKey"]) {
    // Not prevented: the key is still the browser's or bb's.
    expect(fireEvent.keyDown(list, { key: "ArrowUp", [held]: true })).toBe(true);
    expect(list.contains(document.activeElement)).toBe(false);
  }
  fireEvent.keyDown(list, { key: "ArrowUp" });
  expect(document.activeElement).toBe(steps.at(-1));
});

test.each(["are read", "still load", "are all filtered out"])(
  "a summary that arrives late, while the files %s, moves nothing being read",
  async (files) => {
    const state = server({
      description: "Fixes the helmet overlap.",
      files: [file("src/a.ts", 1)],
    });
    const viewed = files === "are all filtered out" ? [{ path: "src/a.ts", blob: blob(1) }] : [];
    state.guide = { ...state.guide, viewed };
    const answer = deferred<Awaited<ReturnType<Handlers["changeFiles"]>>>();
    const slot = renderSourceControl(
      Guided,
      {},
      {
        ...handlers(state),
        ...(files === "still load" ? { changeFiles: () => answer.promise } : {}),
      },
    );
    const description = await slot.findByTestId("sc-description");
    if (files !== "still load") await slot.findByTestId("sc-guided-cards");
    if (files === "are all filtered out") {
      fireEvent.keyDown(slot.getByRole("button", { name: "Diff options" }), { key: "Enter" });
      fireEvent.click(await slot.findByText("Hide viewed files"));
      await waitFor(() => expect(slot.queryByTestId("sc-file-card")).toBeNull());
    }
    const scroller = description.closest<HTMLElement>(".overflow-y-auto")!;
    // jsdom lays nothing out: the summary is 100px tall, and the cards start 300px under the text.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this === scroller) return new DOMRect(0, 0, 800, 600);
      const summary = slot.queryByTestId("sc-guide-summary");
      const under = summary && !summary.contains(this) && !this.contains(summary) ? 100 : 0;
      const cards = this === description.parentElement?.lastElementChild ? 300 : 0;
      return new DOMRect(0, under + cards - scroller.scrollTop, 800, 200);
    });
    scroller.scrollTop = 40;
    const top = description.getBoundingClientRect().top;
    state.guide = doneGuide(HEAD, { viewed });
    // Settles only once the files, too, are read.
    const settled = slot.experimental_invalidateRpc([guideTag(KEY)]);
    await slot.findByTestId("sc-guide-summary");
    expect(scroller.scrollTop).toBe(140);
    expect(description.getBoundingClientRect().top).toBe(top);
    answer.resolve({ ok: true, files: state.files, more: false });
    await settled;
  },
);

test("already-viewed files start collapsed with a review count badge and expand on click", async () => {
  const state = server({
    items: [comment("src/a.ts")],
    guide: {
      ...EMPTY_GUIDE_VIEW,
      state: "done",
      phase: "done",
      revision: HEAD,
      guide: guideFor(HEAD),
      viewed: [{ path: "src/a.ts", blob: blob(1) }],
    },
  });
  const slot = render(state);
  const cards = await slot.findByTestId("sc-guided-cards");
  await waitFor(() => expect(card(cards, "src/a.ts").getAttribute("data-open")).toBe("false"));
  expect(card(cards, "src/b.ts").getAttribute("data-open")).toBe("true");
  expect(within(card(cards, "src/a.ts")).getByTestId("sc-file-collapsed-counts").textContent).toBe(
    "1 comment",
  );
  // Clicking the header toggles an already-viewed collapsed file open.
  fireEvent.click(within(card(cards, "src/a.ts")).getByRole("button", { expanded: false }));
  expect(card(cards, "src/a.ts").getAttribute("data-open")).toBe("true");
  expect(within(card(cards, "src/a.ts")).queryByTestId("sc-file-collapsed-counts")).toBeNull();
});

const heading = (slot: ReturnType<typeof render>) =>
  within(slot.getByTestId("sc-guide-status")).getByRole("heading").textContent;

test("Try again stays pending until the guide's read shows the run, and comes back if none started", async () => {
  const failed = failedGuide("Quota reached.", null);
  const running: GuideView = { ...failed, state: "running", phase: "waiting", problem: null };
  // Reads answer only when the test lets them, to hold the gap between the answer and the read.
  let release = () => {};
  let gate = Promise.resolve();
  const state = server({ guide: failed });
  state.guideRead = async ({ keys }) => {
    await gate;
    return mapKeys(keys, () => structuredClone(state.guide));
  };
  state.rewrite = () => {
    gate = new Promise((resolve) => (release = resolve));
    state.guide = running;
    return running;
  };
  const slot = render(state);
  const action = () => slot.getByTestId("sc-guide-action") as HTMLButtonElement;
  await waitFor(() => expect(label(action())).toBe("Try again"));
  fireEvent.click(action());
  await waitFor(() =>
    expect(slot.inspection.rpcCalls.some((call) => call.method === "rewriteGuide")).toBe(true),
  );
  // Answered, but the read has not come back: no flash back to Try again.
  await act(async () => {});
  expect([label(action()), action().disabled]).toEqual(["Starting…", true]);
  // The shown label is the button's name inside the polite region, so its change is announced.
  expect(action().getAttribute("aria-label")).toBeNull();
  expect(
    within(slot.getByTestId("sc-guide-status")).getByRole("button", { name: "Starting…" }),
  ).toBe(action());
  release();
  await waitFor(() => expect(heading(slot)).toBe("Writing the guide"));
  expect(action().disabled).toBe(true);
  // It fails again, and the next Try again starts nothing: the button comes back.
  state.guide = failed;
  state.rewrite = () => failed;
  await slot.experimental_invalidateRpc([guideTag(KEY)]);
  await waitFor(() => expect(label(action())).toBe("Try again"));
  fireEvent.click(action());
  await waitFor(() => expect([label(action()), action().disabled]).toEqual(["Try again", false]));
});

test("the file picker follows guide order and opens a match by keyboard without saving a mark", async () => {
  const slot = render(server({ guide: doneGuide(HEAD) }));
  const search = await slot.findByRole("button", { name: "Jump to file or section" });
  fireEvent.click(search);
  const input = await slot.findByRole("combobox", { name: "Find file" });
  fireEvent.change(input, { target: { value: "nothing" } });
  expect(slot.getByText("No matching files.")).toBeTruthy();
  fireEvent.change(input, { target: { value: "SRC .ts" } });
  const names = slot.getAllByRole("option").map((option) => option.title);
  expect(names).toEqual(["src/c.ts", "src/b.ts", "src/a.ts"]);
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(slot.queryByRole("combobox")).toBeNull());
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
    options: { subPath: reviewPath({ key: KEY, tab: "overview", path: "src/b.ts" }) },
  });
  expect(slot.inspection.rpcCalls.some((call) => call.method === "setViewed")).toBe(false);
});

test("previous, next and unviewed navigation follow the visible order and never leave this change", async () => {
  const slot = render(
    server({ guide: doneGuide(HEAD, { viewed: [{ path: "src/b.ts", blob: blob(2) }] }) }),
  );
  const toolbar = within(await slot.findByTestId("sc-file-toolbar"));
  const previous = toolbar.getByRole("button", { name: "Previous file" });
  const next = toolbar.getByRole("button", { name: "Next file" });
  expect(previous.hasAttribute("disabled")).toBe(true);
  const target = (path: string) =>
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
      options: { subPath: reviewPath({ key: KEY, tab: "overview", path }) },
    });
  // The reader starts in the introduction. No file has reached the reading band yet.
  fireEvent.click(next);
  target("src/c.ts");
  fireEvent.click(next);
  target("src/b.ts");
  fireEvent.click(previous);
  target("src/c.ts");
  fireEvent.click(toolbar.getByRole("button", { name: "Next unviewed file" }));
  target("src/a.ts");
  expect(next.hasAttribute("disabled")).toBe(true);
  const column = slot.getByTestId("sc-diff-column");
  fireEvent.keyDown(column, { key: "ArrowUp", altKey: true });
  target("src/b.ts");
  fireEvent.keyDown(column, { key: "ArrowUp" });
  target("src/b.ts");
  fireEvent.keyDown(column, { key: "ArrowUp", altKey: true, isComposing: true });
  target("src/b.ts");
});

test("hide viewed respects changed blobs and offers a way back when everything is viewed", async () => {
  const slot = render(
    server({
      guide: doneGuide(HEAD, {
        viewed: [
          { path: "src/a.ts", blob: blob(1) },
          { path: "src/b.ts", blob: blob(2) },
          { path: "src/c.ts", blob: blob(9) },
        ],
      }),
    }),
  );
  fireEvent.keyDown(await slot.findByRole("button", { name: "Diff options" }), { key: "Enter" });
  fireEvent.click(await slot.findByText("Hide viewed files"));
  const cards = await slot.findByTestId("sc-guided-cards");
  expect(order(cards)).toEqual(["src/c.ts"]);
  fireEvent.click(within(cards).getByRole("checkbox", { name: "Viewed src/c.ts" }));
  fireEvent.click(await slot.findByRole("button", { name: "Show all files" }));
  expect(order(await slot.findByTestId("sc-guided-cards"))).toEqual([
    "src/c.ts",
    "src/b.ts",
    "src/a.ts",
  ]);
});

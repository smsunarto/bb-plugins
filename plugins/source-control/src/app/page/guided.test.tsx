// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import MarkdownIt from "markdown-it";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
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
import { CompactViewportOverrideProvider } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { installJsdomShims } from "../../../test/jsdom.ts";
import {
  renderSourceControl,
  PageWithDetails,
  resetReviewStores,
  type SourceControlHandlers as Handlers,
} from "../../../test/review-harness.ts";
import { EMPTY_GUIDE_VIEW, type Guide, type GuideView } from "../../core/guide.ts";
import { changeKeySchema, changeTag, guideTag, type ChangeKey } from "../../core/ids.ts";
import type { ReviewItem } from "../../core/items.ts";
import { reviewPath, type ChangeDetail, type ChangeFile } from "../../core/review.ts";
import { FindingsCard } from "../findings-card.tsx";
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

const FAILED = { kind: "failed" as const, site: "bb", detail: "boom" };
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

test("the derived order paints while the guide read hangs", async () => {
  const slot = render(server({ guideRead: () => new Promise(() => {}) }));
  const cards = await slot.findByTestId("sc-guided-cards");
  await waitFor(() => expect(order(cards)).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]));
  expect(slot.queryByTestId("sc-guide-summary")).toBeNull();
  expect(slot.getByTestId("sc-tab-overview").getAttribute("aria-selected")).toBe("true");
});

test("the Overview opens on the pull request's description, above the guide", async () => {
  const slot = render(server({ description: "Fixes the helmet overlap at 4:3." }));
  const description = await slot.findByTestId("sc-description");
  expect(description.textContent).toContain("Fixes the helmet overlap at 4:3.");
  expect(description.textContent).toContain("scott");
  const cards = await slot.findByTestId("sc-guided-cards");
  expect(
    description.compareDocumentPosition(cards) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(slot.getByTestId("sc-tab-overview").textContent).toContain("Overview");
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

test("an empty description says so", async () => {
  const slot = render(server());
  const description = await slot.findByTestId("sc-description");
  expect(description.textContent).toContain("No description provided.");
});

test("a run holding its slot says it is preparing, not queued", async () => {
  const state = server();
  state.guide = { ...state.guide, phase: "waiting", queued: false };
  const slot = render(state);
  const status = await slot.findByTestId("sc-guide-status");
  await waitFor(() => expect(status.getAttribute("data-phase")).toBe("waiting"));
  const line = status.querySelector("p")!;
  expect(line.textContent).toBe(
    "Preparing the guide… Files stay in path order until it's written.",
  );
  expect(line.textContent).not.toContain("turn");
});

test("a queued run says why it waits and what comes next, on one line", async () => {
  const state = server();
  state.guide = { ...state.guide, phase: "waiting", queued: true };
  const slot = render(state);
  const status = await slot.findByTestId("sc-guide-status");
  await waitFor(() => expect(status.getAttribute("data-phase")).toBe("waiting"));
  const line = status.querySelector("p")!;
  expect(line.textContent).toBe(
    "Waiting its turn: bb writes 2 guides at a time, oldest first. Files stay in path order until it's written.",
  );
  expect(line.getAttribute("title")).toBe(line.textContent);
  expect(line.className).toContain("truncate");
});

test("the guide landing reorders cards without remounting: focus, composer text and collapsed state stay", async () => {
  const state = server({ items: [comment("src/b.ts")] });
  const slot = render(state);
  const cards = await slot.findByTestId("sc-guided-cards");
  await waitFor(() => expect(order(cards)).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]));
  expect(slot.getByTestId("sc-guide-status").textContent).toContain("bb is writing the guide.");

  // Collapse a.ts, and start a reply on b.ts's comment.
  fireEvent.click(within(card(cards, "src/a.ts")).getByRole("button", { expanded: true }));
  expect(card(cards, "src/a.ts").getAttribute("data-open")).toBe("false");
  const b = card(cards, "src/b.ts");
  fireEvent.click(await within(b).findByTestId("sc-reply"));
  const box = (await within(b).findByRole("textbox", { name: "Reply" })) as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: "Key it by account" } });
  act(() => box.focus());

  state.guide = { ...state.guide, state: "done", phase: "done", guide: guideFor(HEAD) };
  await slot.experimental_invalidateRpc([guideTag(KEY)]);
  await waitFor(() => expect(order(cards)).toEqual(["src/c.ts", "src/b.ts", "src/a.ts"]));

  expect(card(cards, "src/b.ts")).toBe(b);
  expect(within(b).getByRole("textbox", { name: "Reply" })).toBe(box);
  expect(box.value).toBe("Key it by account");
  expect(document.activeElement).toBe(box);
  expect(card(cards, "src/a.ts").getAttribute("data-open")).toBe("false");
  expect(slot.getByTestId("sc-guide-summary").textContent).toContain(
    "The risk is in the host client.",
  );
  expect(slot.getAllByTestId("sc-file-note")[0]!.textContent).toBe("The client itself");
  expect(slot.queryByTestId("sc-guide-status")).toBeNull();
});

test("viewed marks count only at the blob they were made on, and unknown blobs cannot be marked", async () => {
  // a.ts is unchanged since its mark; b.ts changed after it; c.ts has no known blob.
  const state = server({
    files: [file("src/a.ts", 1), file("src/b.ts", 7), file("src/c.ts", undefined)],
    guide: {
      ...EMPTY_GUIDE_VIEW,
      state: "done",
      phase: "done",
      revision: "0dd0dd",
      guide: guideFor("0dd0dd"),
      viewed: [
        { path: "src/a.ts", blob: blob(1) },
        { path: "src/b.ts", blob: blob(2) },
      ],
    },
  });
  const slot = render(state);
  const cards = await slot.findByTestId("sc-guided-cards");
  await waitFor(() => expect(card(cards, "src/a.ts").getAttribute("data-viewed")).toBe("true"));
  expect(card(cards, "src/b.ts").getAttribute("data-viewed")).toBe("false");
  expect(within(card(cards, "src/c.ts")).queryByTestId("sc-viewed-check")).toBeNull();
  expect(slot.getByTestId("sc-viewed-progress").textContent).toContain("1 of 3 viewed");
  // b.ts and c.ts changed since the guide: they leave its groups.
  expect(
    slot.getAllByTestId("sc-guide-group").map((group) => group.getAttribute("data-group")),
  ).toEqual(["rest", "changed-since-guide"]);

  // Marking b.ts writes its current blob, ticks at once and collapses the card.
  fireEvent.click(within(card(cards, "src/b.ts")).getByTestId("sc-viewed-check"));
  expect(card(cards, "src/b.ts").getAttribute("data-viewed")).toBe("true");
  expect(card(cards, "src/b.ts").getAttribute("data-open")).toBe("false");
  await waitFor(() =>
    expect(state.guide.viewed).toContainEqual({ path: "src/b.ts", blob: blob(7) }),
  );
  expect(
    slot.inspection.rpcCalls
      .filter((call) => call.method === "setViewed")
      .map((call) => call.input),
  ).toEqual([{ key: KEY, path: "src/b.ts", blob: blob(7), viewed: true }]);
  await waitFor(() =>
    expect(slot.getByTestId("sc-viewed-progress").textContent).toContain("2 of 3 viewed"),
  );
});

test("openGuide runs once when the review page opens a Change, and never from the thread tab's card", async () => {
  const card = render(server(), () => (
    <FindingsCard changeKey={KEY} threadId="thread-a" head={HEAD} forge="read" visible />
  ));
  await act(async () => {});
  expect(card.inspection.rpcCalls.some((call) => call.method === "openGuide")).toBe(false);
  cleanup();

  const page = render(server());
  await page.findByTestId("sc-guided-cards");
  await page.experimental_invalidateRpc([guideTag(KEY)]);
  await act(async () => {});
  expect(page.inspection.rpcCalls.filter((call) => call.method === "openGuide")).toEqual([
    { method: "openGuide", input: { key: KEY } },
  ]);
});

test("openGuide asks once per mount for a failed guide: a new head while open asks nothing, the next open asks again", async () => {
  const state = server({
    guide: {
      ...EMPTY_GUIDE_VIEW,
      state: "failed",
      phase: "failed",
      revision: HEAD,
      problem: { kind: "failed", site: "bb", detail: "Quota reached." },
    },
  });
  const page = render(state);
  await page.findByTestId("sc-guided-cards");
  const opens = () => page.inspection.rpcCalls.filter((call) => call.method === "openGuide");
  await waitFor(() => expect(opens()).toHaveLength(1));
  state.head = "d00d1e5";
  await page.experimental_invalidateRpc([changeTag(KEY), guideTag(KEY)]);
  await act(async () => {});
  expect(opens()).toHaveLength(1);
  cleanup();
  const again = render(state);
  await again.findByTestId("sc-guided-cards");
  await waitFor(() =>
    expect(again.inspection.rpcCalls.filter((call) => call.method === "openGuide")).toHaveLength(1),
  );
});

test("an empty change that gets commits while open asks for its guide once at the new head", async () => {
  // The server settled the empty Change with no run at its head.
  const state = server({
    files: [],
    guide: { ...EMPTY_GUIDE_VIEW, state: "none", phase: "none", revision: HEAD },
  });
  const page = render(state);
  await page.findByText("This change has no file changes.");
  const opens = () => page.inspection.rpcCalls.filter((call) => call.method === "openGuide");
  await waitFor(() => expect(opens()).toHaveLength(1));
  // The agent commits files: a new head with something to guide.
  state.head = "d00d1e5";
  state.files = FILES;
  await page.experimental_invalidateRpc([changeTag(KEY), guideTag(KEY)]);
  await waitFor(() => expect(opens()).toHaveLength(2));
  // More reads at that head ask nothing more.
  await page.experimental_invalidateRpc([changeTag(KEY), guideTag(KEY)]);
  await act(async () => {});
  expect(opens()).toHaveLength(2);
});

test("an openGuide that fails is asked again on the next guide read", async () => {
  const state = server();
  let refuse = true;
  const page = renderSourceControl(
    Guided,
    {},
    {
      ...handlers(state),
      openGuide: () => {
        if (refuse) throw new Error("offline");
        return state.guide;
      },
    },
  );
  await page.findByTestId("sc-guided-cards");
  const opens = () => page.inspection.rpcCalls.filter((call) => call.method === "openGuide");
  await waitFor(() => expect(opens()).toHaveLength(1));
  refuse = false;
  state.guide = { ...state.guide, phase: "waiting" };
  await page.experimental_invalidateRpc([guideTag(KEY)]);
  await waitFor(() => expect(opens()).toHaveLength(2));
  // Answered: later reads ask nothing.
  state.guide = { ...state.guide, phase: "writing" };
  await page.experimental_invalidateRpc([guideTag(KEY)]);
  await act(async () => {});
  expect(opens()).toHaveLength(2);
});

test("a change with no files shows only its empty state, whatever the guide's state", async () => {
  const page = render(
    server({
      files: [],
      guide: {
        ...EMPTY_GUIDE_VIEW,
        state: "failed",
        phase: "failed",
        problem: { kind: "failed", site: "bb", detail: "An earlier run failed." },
      },
    }),
  );
  await page.findByText("This change has no file changes.");
  await act(async () => {});
  expect(page.queryByTestId("sc-guide-status")).toBeNull();
  // The server settles an empty Change; the page still asks.
  expect(page.inspection.rpcCalls.some((call) => call.method === "openGuide")).toBe(true);
});

function phone() {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
}

test("the phone's guided screen keeps the review bar and its clearance while the guide is written", async () => {
  phone();
  vi.stubGlobal(
    "ResizeObserver",
    class extends ResizeObserver {
      private readonly callback: ResizeObserverCallback;

      constructor(callback: ResizeObserverCallback) {
        super(callback);
        this.callback = callback;
      }
      override observe(target: Element, options?: ResizeObserverOptions) {
        if (options?.box === "border-box") {
          const size = { blockSize: 116, inlineSize: 390 };
          this.callback(
            [
              {
                target,
                borderBoxSize: [size],
                contentBoxSize: [size],
                devicePixelContentBoxSize: [size],
                contentRect: new DOMRect(0, 0, 390, 116),
              },
            ],
            this,
          );
        }
      }
    },
  );
  const slot = render(server({ items: [comment("src/b.ts")] }));
  await slot.findByTestId("sc-phone-header");
  const status = await slot.findByTestId("sc-guide-status");
  expect(status.getAttribute("data-phase")).toBe("writing");
  expect(status.textContent).toContain("Files are in path order until then.");
  const guided = within(slot.getByTestId("sc-guided"));
  const column = guided.getByTestId("sc-diff-column");
  const bar = within(column).getByTestId("sc-review-bar");
  expect(column.style.getPropertyValue("--sc-review-bar-space")).toBe("116px");
  expect(within(bar).getByTestId("sc-send")).toBeTruthy();
  await waitFor(() =>
    expect(within(bar).getByTestId("sc-review-bar-position").textContent).toBe("1 item"),
  );
  fireEvent.click(within(bar).getByRole("button", { name: "Next item" }));
  expect(within(bar).getByTestId("sc-review-bar-position").textContent).toBe("1 of 1");
});

test("on a phone a failed guide names why and Try again asks for a rewrite", async () => {
  phone();
  const state = server({
    guide: {
      ...EMPTY_GUIDE_VIEW,
      state: "failed",
      phase: "failed",
      problem: {
        kind: "failed",
        site: "bb",
        detail: "The guide run stopped without a guide. Its last message: “Quota reached.”",
      },
    },
  });
  const slot = render(state);
  const status = await slot.findByTestId("sc-guide-status");
  // Polite, so a page opened on a failed guide does not interrupt.
  expect(status.getAttribute("aria-live")).toBe("polite");
  expect(status.getAttribute("role")).toBeNull();
  expect(within(status).getByRole("heading").textContent).toBe("bb couldn't write the guide");
  expect(status.textContent).toContain("Its last message: “Quota reached.”");
  expect(status.textContent).not.toContain("checkout moved");
  fireEvent.click(within(status).getByTestId("sc-guide-action"));
  await waitFor(() =>
    expect(slot.inspection.rpcCalls.some((call) => call.method === "rewriteGuide")).toBe(true),
  );
  // The retry keeps the callout's frame while it writes, so the page below does not jump.
  await slot.experimental_invalidateRpc([guideTag(KEY)]);
  await waitFor(() =>
    expect(within(slot.getByTestId("sc-guide-status")).getByRole("heading").textContent).toBe(
      "Writing the guide",
    ),
  );
  // Same text as the failure it retries, so its height holds.
  expect(slot.getByTestId("sc-guide-status").textContent).toContain(
    "Its last message: “Quota reached.”",
  );
  const busy = within(slot.getByTestId("sc-guide-status")).getByTestId("sc-guide-action");
  expect([label(busy), (busy as HTMLButtonElement).disabled]).toEqual(["Writing…", true]);
  // It fails again: the same frame says why.
  state.guide = {
    ...state.guide,
    state: "failed",
    phase: "failed",
    problem: { kind: "failed", site: "bb", detail: "Still out of quota." },
  };
  await slot.experimental_invalidateRpc([guideTag(KEY)]);
  await waitFor(() =>
    expect(slot.getByTestId("sc-guide-status").textContent).toContain("Still out of quota."),
  );
});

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

test("a guide for an earlier head whose files are all unchanged still offers Regenerate guide, without pointing at changed files", async () => {
  const state = server({
    files: FILES,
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
  await waitFor(() =>
    expect(
      slot.getAllByTestId("sc-guide-group").map((group) => group.getAttribute("data-group")),
    ).toEqual(["client", "rest"]),
  );
  expect(within(status).getByRole("heading").textContent).toBe("This guide is out of date");
  expect(status.textContent).toContain("It was written for an earlier commit.");
  expect(status.textContent).not.toContain("listed at the end");
  expect(label(within(status).getByTestId("sc-guide-action"))).toBe("Regenerate guide");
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

test("a press, a pick or closing the reading order ends the pointer's wait to open it", async () => {
  const slot = render(threeSteps());
  const order = await slot.findByTestId("sc-reading-order");
  const pointer = pointerOn(order);
  const list = () => slot.queryByTestId("sc-reading-order-list");
  const closes = [
    () => fireEvent.click(slot.getAllByTestId("sc-order-step")[1]!),
    () => fireEvent.keyDown(list()!, { key: "Escape" }),
  ];
  for (const close of closes) {
    pointer("pointerover", "mouse");
    fireEvent.click(order);
    close();
    await act(() => new Promise((resolve) => setTimeout(resolve, 120)));
    expect(list()).toBeNull();
    pointer("pointerout", "mouse");
  }
});

test("on a compact width a resting pointer opens no drawer", async () => {
  const slot = render(threeSteps(), () => (
    <CompactViewportOverrideProvider isCompactViewport>
      <Guided />
    </CompactViewportOverrideProvider>
  ));
  const order = await slot.findByTestId("sc-reading-order");
  pointerOn(order)("pointerover", "mouse");
  await act(() => new Promise((resolve) => setTimeout(resolve, 120)));
  expect(order.getAttribute("aria-expanded")).toBe("false");
});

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

test("the reading order opens under a resting pointer without taking focus, and a press keeps it", async () => {
  const slot = render(threeSteps());
  const order = await slot.findByTestId("sc-reading-order");
  const pointer = pointerOn(order);
  pointer("pointerover", "touch");
  await new Promise((resolve) => setTimeout(resolve, 120));
  expect(slot.queryByTestId("sc-reading-order-list")).toBeNull();
  pointer("pointerout", "touch");
  pointer("pointerover", "mouse");
  const list = await slot.findByTestId("sc-reading-order-list");
  expect(list.contains(document.activeElement)).toBe(false);
  fireEvent.click(order);
  expect(list.contains(document.activeElement)).toBe(true);
  pointer("pointerout", "mouse");
  await new Promise((resolve) => setTimeout(resolve, 220));
  expect(slot.getByTestId("sc-reading-order-list")).toBeTruthy();
});

test("a list left open does not come back by itself when a shorter guide grows again", async () => {
  const state = threeSteps();
  const long = state.guide;
  const slot = render(state);
  fireEvent.click(await slot.findByTestId("sc-reading-order"));
  await slot.findByTestId("sc-reading-order-list");
  state.guide = doneGuide(HEAD);
  await slot.experimental_invalidateRpc([guideTag(KEY)]);
  await waitFor(() => expect(slot.queryByTestId("sc-reading-order")).toBeNull());
  state.guide = long;
  await slot.experimental_invalidateRpc([guideTag(KEY)]);
  await slot.findByTestId("sc-reading-order");
  expect(slot.queryByTestId("sc-reading-order-list")).toBeNull();
});

test("with fewer than three steps there is no reading order to float; every file is in Jump to", async () => {
  const slot = render(server());
  expect(await slot.findByTestId("sc-guided-cards")).toBeTruthy();
  expect(slot.queryByTestId("sc-reading-order")).toBeNull();
  expect(slot.getByRole("button", { name: "Jump to file or section" })).toBeTruthy();
});

test("bb's summary leads the page, above the description and the guide's state", async () => {
  const state = threeSteps();
  state.description = "Fixes the helmet overlap.";
  state.guide = { ...state.guide, state: "failed", phase: "failed", problem: FAILED };
  const slot = render(state);
  const summary = await slot.findByTestId("sc-guide-summary");
  await slot.findByTestId("sc-description");
  await slot.findByTestId("sc-guided-cards");
  const parts = ["sc-guide-summary", "sc-description", "sc-guide-status", "sc-guided-cards"];
  const drawn = [...slot.container.querySelectorAll("[data-testid]")]
    .map((element) => element.getAttribute("data-testid")!)
    .filter((id) => parts.includes(id));
  expect(drawn).toEqual(parts);
  expect(summary.textContent).toContain("The risk is in the host client.");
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
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this === scroller) return new DOMRect(0, 0, 800, 600);
        const summary = slot.queryByTestId("sc-guide-summary");
        const under = summary && !summary.contains(this) && !this.contains(summary) ? 100 : 0;
        const cards = this === description.parentElement?.lastElementChild ? 300 : 0;
        return new DOMRect(0, under + cards - scroller.scrollTop, 800, 200);
      },
    );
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

test("binary files and 0-change renames skip changePatches and render empty text without skeleton", async () => {
  const requested: string[] = [];
  const state = server({
    files: [
      {
        path: "assets/logo.png",
        kind: "added",
        previousPath: null,
        additions: 0,
        deletions: 0,
        binary: true,
        blob: blob(8),
      },
      {
        path: "src/moved.ts",
        kind: "renamed",
        previousPath: "src/old.ts",
        additions: 0,
        deletions: 0,
        binary: false,
        blob: blob(9),
      },
    ],
  });
  const slot = renderSourceControl(
    ReviewPanel,
    { subPath: reviewPath({ key: KEY, tab: "files" }) },
    {
      ...handlers(state),
      changePatches: ({ paths }) => {
        requested.push(...paths);
        return { ok: true as const, value: { files: [] } };
      },
    },
  );
  // Pure 0-change renames start folded; expanding still renders empty text without calling changePatches.
  const firstEmpty = await slot.findAllByTestId("sc-patch-empty");
  expect(firstEmpty).toHaveLength(1);
  const movedCard = card(slot.getByTestId("sc-files"), "src/moved.ts");
  expect(movedCard.getAttribute("data-open")).toBe("false");
  fireEvent.click(within(movedCard).getByRole("button", { expanded: false }));
  const empties = await slot.findAllByTestId("sc-patch-empty");
  expect(empties).toHaveLength(2);
  expect(slot.queryByTestId("sc-patch-loading")).toBeNull();
  expect(requested).toEqual([]);
  expect(empties.map((el) => el.textContent)).toEqual([
    "No text to show. The file is binary or its contents did not change.",
    "Renamed from src/old.ts.",
  ]);
});

const heading = (slot: ReturnType<typeof render>) =>
  within(slot.getByTestId("sc-guide-status")).getByRole("heading").textContent;
const reason = (slot: ReturnType<typeof render>) =>
  slot.getByTestId("sc-guide-status").querySelector("p")!;

test("a run that starts on its own keeps the callout with the latest failure, dimmed, never an older one", async () => {
  const state = server({ guide: failedGuide("First failure, a long quota message.") });
  const slot = render(state);
  await waitFor(() => expect(heading(slot)).toBe("bb couldn't write the guide"));
  // Try again; that run fails with another reason.
  fireEvent.click(within(slot.getByTestId("sc-guide-status")).getByTestId("sc-guide-action"));
  await waitFor(() =>
    expect(slot.inspection.rpcCalls.some((call) => call.method === "rewriteGuide")).toBe(true),
  );
  await slot.experimental_invalidateRpc([guideTag(KEY)]);
  await waitFor(() => expect(heading(slot)).toBe("Writing the guide"));
  state.guide = failedGuide("Second failure.");
  await slot.experimental_invalidateRpc([guideTag(KEY)]);
  await waitFor(() => expect(reason(slot).textContent).toBe("Second failure."));
  // A new head starts a run with no click: the frame holds the second reason, dimmed and hidden from readers.
  state.guide = { ...state.guide, state: "running", phase: "waiting", problem: null };
  await slot.experimental_invalidateRpc([guideTag(KEY)]);
  await waitFor(() => expect(heading(slot)).toBe("Writing the guide"));
  expect(reason(slot).textContent).toBe("Second failure.");
  expect(reason(slot).getAttribute("aria-hidden")).toBe("true");
  expect(label(slot.getByTestId("sc-guide-action"))).toBe("Starting…");
  // It writes the guide: the callout goes.
  state.guide = {
    ...state.guide,
    state: "done",
    phase: "done",
    guide: guideFor(HEAD),
  };
  await slot.experimental_invalidateRpc([guideTag(KEY)]);
  await waitFor(() => expect(slot.queryByTestId("sc-guide-status")).toBeNull());
});

test("Regenerate guide keeps the out-of-date callout's frame while it rewrites", async () => {
  const state = server({ guide: doneGuide("0dd0dd") });
  const slot = render(state);
  await waitFor(() => expect(heading(slot)).toBe("This guide is out of date"));
  const text = reason(slot).textContent;
  fireEvent.click(within(slot.getByTestId("sc-guide-status")).getByTestId("sc-guide-action"));
  await waitFor(() =>
    expect(slot.inspection.rpcCalls.some((call) => call.method === "rewriteGuide")).toBe(true),
  );
  await slot.experimental_invalidateRpc([guideTag(KEY)]);
  await waitFor(() => expect(heading(slot)).toBe("Rewriting the guide"));
  expect(reason(slot).textContent).toBe(text);
  expect(label(slot.getByTestId("sc-guide-action"))).toBe("Writing…");
});

test("the callout's button is as wide as the longest label it can show, through its run", async () => {
  const state = server({ guide: failedGuide("Quota reached.", null) });
  const slot = render(state);
  const cells = () =>
    [...slot.getByTestId("sc-guide-action").querySelectorAll("span.col-start-1")].map((cell) => [
      cell.textContent,
      cell.classList.contains("invisible"),
    ]);
  await waitFor(() =>
    expect(cells()).toEqual([
      ["Try again", false],
      ["Starting…", true],
      ["Writing…", true],
    ]),
  );
  // Its run keeps the same cells, so the width holds while it writes.
  fireEvent.click(slot.getByTestId("sc-guide-action"));
  await waitFor(() => expect(heading(slot)).toBe("Writing the guide"));
  expect(cells()).toEqual([
    ["Try again", true],
    ["Starting…", true],
    ["Writing…", false],
  ]);
  cleanup();
  const stale = render(server({ guide: doneGuide("0dd0dd") }));
  const button = await stale.findByTestId("sc-guide-action");
  expect([...button.querySelectorAll("span.col-start-1")].map((cell) => cell.textContent)).toEqual([
    "Regenerate guide",
    "Starting…",
    "Writing…",
  ]);
});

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

test("Try again comes back when the run fails before the guide's read shows it", async () => {
  const running: GuideView = {
    ...failedGuide("x"),
    state: "running",
    phase: "waiting",
    problem: null,
  };
  const state = server({ guide: failedGuide("Quota reached.") });
  // The answer says the run is waiting; by the read, it has failed with a new reason.
  state.rewrite = () => {
    state.guide = failedGuide("Add acme/api as a bb project first.");
    return running;
  };
  const slot = render(state);
  const action = () => slot.getByTestId("sc-guide-action") as HTMLButtonElement;
  await waitFor(() => expect(label(action())).toBe("Try again"));
  fireEvent.click(action());
  await waitFor(() => expect(reason(slot).textContent).toBe("Add acme/api as a bb project first."));
  await waitFor(() => expect([label(action()), action().disabled]).toEqual(["Try again", false]));
  // The same failure again, word for word: the first read after the answer still frees it.
  fireEvent.click(action());
  await waitFor(() =>
    expect(slot.inspection.rpcCalls.filter((call) => call.method === "rewriteGuide")).toHaveLength(
      2,
    ),
  );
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

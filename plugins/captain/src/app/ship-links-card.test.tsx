// @vitest-environment jsdom
import { fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import type { AskItem, NoteItem } from "../contract/queue.ts";
import type { ShipSummary } from "../contract/ship.ts";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN, SHIP_HEAD: HEAD, ui: U } = A;
const { banner } = await A.loadCaptainSlots();
const CAPTAIN_PROJECT = "proj_captain_home";
/** The project of the pane beside the Captain's, which a link must never use. */
const context = { projectId: "proj_other_split", threadId: CAPTAIN };
const TASK_PAGE = "/plugins/scott-tasks/tasks/task/BBP-185";
const LINEAR = "https://linear.app/acme/issue/NEW-185";
const BASE_PR = {
  ...A.makeShipSummary().pr!,
  number: 297,
  url: "https://github.com/smsunarto/bb-plugins/pull/297",
  headBranch: "scott/bbp-185",
};
const makeSummary = (overrides: Partial<ShipSummary> = {}): ShipSummary =>
  A.makeShipSummary({ crewBranch: "scott/bbp-185", pr: BASE_PR, ...overrides });
const DIRECT = { path: "direct", pr: null } as const;
/** What the change is compared with is the commit it was reviewed on, not a branch that moves. */
const COMPARE = `https://github.com/smsunarto/bb-plugins/compare/${"b".repeat(40)}...${HEAD}`;

afterEach(A.cleanupBannerTest);

/** The banner with one ship question, opened. */
async function openShip(
  summary: ShipSummary | null,
  options: { ask?: Partial<AskItem>; pendingReview?: boolean } = {},
) {
  const { slot } = A.renderShipBanner(banner, {
    summary,
    ask: { text: "Ship BBP-185?", task: "BBP-185", ...options.ask },
    context,
    pendingReview: options.pendingReview,
  });
  await U.findId(slot, "captain-needs-you");
  if (U.openKey() === null) U.toggleRow("ask:a1");
  await U.findBtn(slot, "Don’t ship");
  return slot;
}

async function openNote(o: Partial<NoteItem>) {
  const { slot } = A.renderCaptainBanner(banner, {
    notes: [A.makeNote({ captainProjectId: CAPTAIN_PROJECT, ...o })],
    context,
  });
  await U.findId(slot, "captain-needs-you");
  U.toggleRow("note:n1");
  return slot;
}

describe("an opened ship question's links", () => {
  test("a PR's links work from the stored preview, before its review is read", async () => {
    const slot = await openShip(makeSummary(), { pendingReview: true });
    const pr = U.link(slot, "Open PR #297 on GitHub");
    expect([U.attr(pr, "href"), U.attr(pr, "target"), pr.textContent]).toEqual([
      BASE_PR.url,
      "_blank",
      "#297",
    ]);
    expect(pr.title).toBe(
      `Open PR #297 on GitHub: ${BASE_PR.title}, into main at ${HEAD.slice(0, 7)}`,
    );
    const task = U.link(slot, "BBP-185");
    expect(U.attr(task, "href")).toBe(TASK_PAGE);
    for (const link of [pr, task]) {
      link.focus();
      U.focused(link);
    }
    // The browser owns the GitHub link. Until the head is known to match, the diff is the
    // reviewed commits'.
    fireEvent.click(task);
    U.clickBtn(slot, "View diff");
    U.openUrls(slot, TASK_PAGE, COMPARE);
  });

  test("a PR that Source Control cannot name keeps the same link to GitHub", async () => {
    const slot = await openShip(
      makeSummary({
        sourceControlKey: null,
        pr: { ...BASE_PR, headBranch: null, headOwner: null },
      }),
    );
    expect(U.attr(U.link(slot, "Open PR #297 on GitHub"), "href")).toBe(BASE_PR.url);
  });

  test("a direct ship names its target, and its diff is pinned to the reviewed commits", async () => {
    const slot = await openShip(makeSummary({ ...DIRECT, targetBranch: "release/1.0" }));
    expect(U.queryId(slot, "ship-pr-link")).toBeNull();
    expect(slot.getByText("Direct to release/1.0").title).toBe(
      `Ships directly into release/1.0 at ${HEAD.slice(0, 7)}, no pull request`,
    );
    U.clickBtn(slot, "View diff");
    U.openUrls(slot, COMPARE);
  });

  test("a change nothing is known of has no links, and its answers stay", async () => {
    const slot = await openShip(null, { ask: { task: null } });
    expect(slot.queryAllByRole("link")).toEqual([]);
    expect(U.answerNames()).toEqual(["Ship", "Don’t ship", "Remind me later"]);
    U.hasText(U.byId(slot, "ship-error-reason"), "ship snapshot unavailable");
  });

  test.each([
    ["links its task in Linear", LINEAR, "Open NEW-185 in Linear app (Ctrl-click for web)"],
    ["whose task has no page names it without a link", null, null],
  ])("a change %s, and keeps its own links", async (_, taskUrl, title) => {
    const slot = await openShip(makeSummary({ ...DIRECT, taskUrl }), {
      ask: { task: "NEW-185", taskUrl },
    });
    const key = U.byId(slot, "captain-task-key");
    expect(key.textContent).toBe("NEW-185");
    const link = key.closest("a");
    expect([U.attr(link, "href") ?? null, U.attr(link, "title") ?? null]).toEqual([taskUrl, title]);
    U.clickBtn(slot, "View diff");
    U.openUrls(slot, COMPARE);
  });
});

describe("an update's link", () => {
  test("opens the message in the Captain's own project, not the one beside it", async () => {
    const slot = await openNote({ messageSeq: 42, task: "BBP-185" });
    const link = U.byId(slot, "note-jump-to-message");
    const href = `/projects/${CAPTAIN_PROJECT}/threads/${CAPTAIN}#msg=42`;
    expect([U.attr(link, "data-review-kind"), U.attr(link, "href")]).toEqual(["message", href]);
    U.hasText(link, "Open message");
    expect(link.title).toBe("Jump to the Captain’s message");
    fireEvent.click(link);
    U.openUrls(slot, href);
  });

  test.each([
    ["BBP-185", {}, TASK_PAGE, "Open BBP-185 in Tasks"],
    ["NEW-185", { taskUrl: LINEAR }, LINEAR, "Open NEW-185 in Linear app (Ctrl-click for web)"],
  ])("opens %s until its message is known, and names where", async (task, own, href, title) => {
    const slot = await openNote({ task, ...own });
    const link = U.byId(slot, "note-open-task");
    expect([U.attr(link, "data-review-kind"), U.attr(link, "href")]).toEqual(["task", href]);
    U.hasText(link, `Open ${task}`);
    expect(link.title).toBe(title);
  });

  test("is left out when neither its message nor its task has a page", async () => {
    const slot = await openNote({ task: "NEW-185", taskUrl: null });
    expect(slot.queryAllByRole("link")).toEqual([]);
  });
});

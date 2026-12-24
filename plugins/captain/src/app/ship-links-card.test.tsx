// @vitest-environment jsdom
import { cleanup, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import type { AskItem } from "../contract/queue.ts";
import { sourceControlReviewUrl, type ShipSummary } from "../contract/ship.ts";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN, SHIP_HEAD: HEAD, ui: U } = A;
const { banner } = await A.loadCaptainSlots();
const CAPTAIN_PROJECT = "proj_captain_home";
const OTHER_SPLIT_PROJECT = "proj_other_split";
const BASE_PR = {
  ...A.makeShipSummary().pr!,
  number: 297,
  url: "https://github.com/smsunarto/bb-plugins/pull/297",
  headBranch: "scott/bbp-185",
};
const makeSummary = (overrides: Partial<ShipSummary> = {}): ShipSummary =>
  A.makeShipSummary({ crewBranch: "scott/bbp-185", pr: BASE_PR, ...overrides });

afterEach(cleanup);

const renderShipBanner = (
  summary: ShipSummary | null,
  options: {
    itemOverrides?: Partial<AskItem>;
    routeProjectId?: string;
    pendingReview?: boolean;
  } = {},
) =>
  A.renderShipBanner(banner, {
    summary,
    ask: {
      text: "Ship BBP-185?",
      task: "BBP-185",
      captainProjectId: CAPTAIN_PROJECT,
      ...options.itemOverrides,
    },
    context: { projectId: options.routeProjectId ?? OTHER_SPLIT_PROJECT, threadId: CAPTAIN },
    pendingReview: options.pendingReview,
  }).slot;

function expectNavigates(
  slot: ReturnType<typeof renderShipBanner>,
  links: HTMLElement[],
  urls: string[],
) {
  for (const link of links) fireEvent.click(link);
  U.openUrls(slot, ...urls);
}

describe("the ship ask's links in its action row", () => {
  test("renders immediate links during pending first render using Captain's own projectId (not split route projectId) and navigates on click", async () => {
    const key = "gh:smsunarto/bb-plugins:smsunarto:scott/bbp-185";
    const slot = renderShipBanner(makeSummary({ sourceControlKey: key }), {
      pendingReview: true,
      routeProjectId: OTHER_SPLIT_PROJECT,
      itemOverrides: { messageSeq: 42, captainProjectId: CAPTAIN_PROJECT },
    });

    const scLink = await U.findId(slot, "ship-source-control-link");
    expect(U.attr(scLink, "href")).toBe(sourceControlReviewUrl(key));
    U.hasText(scLink, "Source Control");
    // The PR repeats the path line, so the row names only where the link goes.
    U.noText(scLink, "PR #297");
    expect(U.attr(scLink, "title")).toBe("Open PR #297 in Source Control");
    expect(scLink.closest("[data-captain-ship-footer]")).not.toBeNull();

    const jumpLink = await U.findId(slot, "ship-jump-to-review");
    const msgHref = `/projects/${CAPTAIN_PROJECT}/threads/${CAPTAIN}#msg=42`;
    expect([U.attr(jumpLink, "data-review-kind"), U.attr(jumpLink, "href")]).toEqual([
      "message",
      msgHref,
    ]);
    U.hasText(jumpLink, "Jump to review");

    // Keyboard focus stays on the link elements when focused.
    for (const link of [scLink, jumpLink]) {
      link.focus();
      U.focused(link);
    }

    // Click behavior triggers BB navigation intents for both links.
    expectNavigates(slot, [scLink, jumpLink], [sourceControlReviewUrl(key), msgHref]);
  });

  test("Direct ship ask renders pinned GitHub compare link and falls back to task detail page when no message is persisted", async () => {
    const compareHref = `https://github.com/smsunarto/bb-plugins/compare/release%2F1.0...${HEAD}`;
    const slot = renderShipBanner(
      makeSummary({
        path: "direct",
        pr: null,
        targetBranch: "release/1.0",
        crewBranch: "scott/direct-fix",
      }),
    );

    const scLink = await U.findId(slot, "ship-source-control-link");
    expect([U.attr(scLink, "data-link-kind"), U.attr(scLink, "href")]).toEqual([
      "external",
      compareHref,
    ]);
    U.hasText(scLink, "GitHub compare");
    expect(U.attr(scLink, "title")).toBe(`Compare release/1.0...${HEAD.slice(0, 7)} on GitHub`);

    const taskLink = await U.findId(slot, "ship-jump-to-review");
    expect([U.attr(taskLink, "data-review-kind"), U.attr(taskLink, "href")]).toEqual([
      "task",
      "/plugins/scott-tasks/tasks/task/BBP-185",
    ]);
    U.hasText(taskLink, "Open task");
    expect(taskLink.title).toContain("BBP-185");
    expectNavigates(
      slot,
      [scLink, taskLink],
      [compareHref, "/plugins/scott-tasks/tasks/task/BBP-185"],
    );
  });

  test.each([
    [
      "PR ask without Source Control key shows GitHub heading (not GitHub compare)",
      makeSummary({
        sourceControlKey: null,
        pr: { ...BASE_PR, headBranch: null, headOwner: null },
      }),
      "pr" as const,
      "GitHub",
      "GitHub compare",
      "Open PR #297 on GitHub",
    ],
    [
      "direct ship shows GitHub compare heading",
      makeSummary({ path: "direct", pr: null, sourceControlKey: null }),
      "direct" as const,
      "GitHub compare",
      null,
      `Compare main...${HEAD.slice(0, 7)} on GitHub`,
    ],
  ])("%s", async (_name, summary, shipPath, expectedText, absentText, expectedTitle) => {
    const slot = renderShipBanner(summary, { itemOverrides: { shipPath } });
    const link = await U.findId(slot, "ship-source-control-link");
    U.hasText(link, expectedText);
    if (absentText !== null) U.noText(link, absentText);
    expect(U.attr(link, "title")).toBe(expectedTitle);
  });

  test("omits the review link when task and messageSeq are absent, and omits both links when summary is unavailable", async () => {
    const onlySc = renderShipBanner(makeSummary({ sourceControlKey: null }), {
      itemOverrides: { task: null, messageSeq: null },
    });
    await U.findId(onlySc, "ship-path-line");
    expect(U.byId(onlySc, "ship-source-control-link")).toBeTruthy();
    expect(U.queryId(onlySc, "ship-jump-to-review")).toBeNull();
    cleanup();

    const none = renderShipBanner(null, { itemOverrides: { task: null, messageSeq: null } });
    // Later still closes the row, and neither ship link renders.
    expect(await U.findBtn(none, "Remind me later")).toBeTruthy();
    expect(U.queryId(none, "ship-source-control-link")).toBeNull();
    expect(U.queryId(none, "ship-jump-to-review")).toBeNull();
  });
});

test("native task links retain the pinned compare target and name Linear", async () => {
  const taskUrl = "https://linear.app/acme/issue/NEW-185";
  const slot = renderShipBanner(makeSummary({ path: "direct", pr: null, taskUrl }), {
    itemOverrides: { task: "NEW-185", taskUrl },
  });
  const link = await U.findId(slot, "ship-jump-to-review");
  expect([U.attr(link, "href"), U.attr(link, "title")]).toEqual([
    taskUrl,
    "Open NEW-185 in Linear app (Ctrl-click for web)",
  ]);
  expect(U.attr(await U.findId(slot, "ship-source-control-link"), "href")).toContain("/compare/");
});

test("excluded native history keeps the change link without a legacy review link", async () => {
  const slot = renderShipBanner(makeSummary({ path: "direct", pr: null, taskUrl: null }), {
    itemOverrides: { taskUrl: null },
  });
  await U.findId(slot, "ship-source-control-link");
  expect(U.queryId(slot, "ship-jump-to-review")).toBeNull();
});

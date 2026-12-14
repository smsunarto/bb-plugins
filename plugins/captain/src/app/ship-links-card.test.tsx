// @vitest-environment jsdom
import { cleanup, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import type { QueueItem } from "../contract/queue.ts";
import { sourceControlReviewUrl, type ShipSummary } from "../contract/ship.ts";
import {
  CAPTAIN,
  SHIP_HEAD as HEAD,
  loadCaptainSlots,
  makeShipAsk,
  makeShipSummary,
  renderCaptainBanner,
} from "../../test/app-fixtures.ts";

const { banner } = await loadCaptainSlots();
const CAPTAIN_PROJECT = "proj_captain_home";
const OTHER_SPLIT_PROJECT = "proj_other_split";
const BASE_PR = {
  ...makeShipSummary().pr!,
  number: 297,
  url: "https://github.com/smsunarto/bb-plugins/pull/297",
  headBranch: "scott/bbp-185",
};
const makeSummary = (overrides: Partial<ShipSummary> = {}): ShipSummary =>
  makeShipSummary({ crewBranch: "scott/bbp-185", pr: BASE_PR, ...overrides });

afterEach(cleanup);

function renderShipBanner(
  summary: ShipSummary | null,
  options: {
    itemOverrides?: Partial<Extract<QueueItem, { kind: "ask" }>>;
    routeProjectId?: string;
    pendingReview?: boolean;
  } = {},
) {
  const item = makeShipAsk(summary, {
    text: "Ship BBP-185?",
    task: "BBP-185",
    captainProjectId: CAPTAIN_PROJECT,
    ...options.itemOverrides,
  });
  return renderCaptainBanner(banner, {
    asks: [item],
    context: { projectId: options.routeProjectId ?? OTHER_SPLIT_PROJECT, threadId: CAPTAIN },
    rpc: {
      shipReview: () =>
        options.pendingReview
          ? new Promise(() => {})
          : { summary, unavailableReason: summary === null ? "ship snapshot unavailable" : null },
    },
  }).slot;
}

function expectNavigates(
  slot: ReturnType<typeof renderShipBanner>,
  links: HTMLElement[],
  urls: string[],
) {
  for (const link of links) fireEvent.click(link);
  expect(slot.inspection.navigateCalls).toEqual(urls.map((url) => ({ method: "openUrl", url })));
}

describe("the ship ask's links in its action row", () => {
  test("renders immediate links during pending first render using Captain's own projectId (not split route projectId) and navigates on click", async () => {
    const key = "gh:smsunarto/bb-plugins:smsunarto:scott/bbp-185";
    const slot = renderShipBanner(makeSummary({ sourceControlKey: key }), {
      pendingReview: true,
      routeProjectId: OTHER_SPLIT_PROJECT,
      itemOverrides: { messageSeq: 42, captainProjectId: CAPTAIN_PROJECT },
    });

    const scLink = await slot.findByTestId("ship-source-control-link");
    expect(scLink.getAttribute("href")).toBe(sourceControlReviewUrl(key));
    expect(scLink.textContent).toContain("Source Control");
    // The PR repeats the path line, so the row names only where the link goes.
    expect(scLink.textContent).not.toContain("PR #297");
    expect(scLink.getAttribute("title")).toBe("Open PR #297 in Source Control");
    expect(scLink.closest("[data-captain-ship-footer]")).not.toBeNull();

    const jumpLink = await slot.findByTestId("ship-jump-to-review");
    const msgHref = `/projects/${CAPTAIN_PROJECT}/threads/${CAPTAIN}#msg=42`;
    expect(jumpLink.getAttribute("data-review-kind")).toBe("message");
    expect(jumpLink.getAttribute("href")).toBe(msgHref);
    expect(jumpLink.textContent).toContain("Jump to review");

    // Keyboard focus stays on the link elements when focused.
    for (const link of [scLink, jumpLink]) {
      link.focus();
      expect(document.activeElement).toBe(link);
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

    const scLink = await slot.findByTestId("ship-source-control-link");
    expect(scLink.getAttribute("data-link-kind")).toBe("external");
    expect(scLink.getAttribute("href")).toBe(compareHref);
    expect(scLink.textContent).toContain("GitHub compare");
    expect(scLink.getAttribute("title")).toBe(
      `Compare release/1.0...${HEAD.slice(0, 7)} on GitHub`,
    );

    const taskLink = await slot.findByTestId("ship-jump-to-review");
    expect(taskLink.getAttribute("data-review-kind")).toBe("task");
    expect(taskLink.getAttribute("href")).toBe("/plugins/scott-tasks/tasks/task/BBP-185");
    expect(taskLink.textContent).toContain("Open BBP-185");
    expectNavigates(
      slot,
      [scLink, taskLink],
      [compareHref, "/plugins/scott-tasks/tasks/task/BBP-185"],
    );
  });

  test("shows GitHub heading (not GitHub compare) for PR ask without Source Control key, and GitHub compare for direct ship", async () => {
    const prSlot = renderShipBanner(
      makeSummary({
        sourceControlKey: null,
        pr: { ...BASE_PR, headBranch: null, headOwner: null },
      }),
      { itemOverrides: { shipPath: "pr" } },
    );
    const prLink = await prSlot.findByTestId("ship-source-control-link");
    expect(prLink.textContent).toContain("GitHub");
    expect(prLink.textContent).not.toContain("GitHub compare");
    expect(prLink.getAttribute("title")).toBe("Open PR #297 on GitHub");
    cleanup();

    const directSlot = renderShipBanner(
      makeSummary({ path: "direct", pr: null, sourceControlKey: null }),
      { itemOverrides: { shipPath: "direct" } },
    );
    const directLink = await directSlot.findByTestId("ship-source-control-link");
    expect(directLink.textContent).toContain("GitHub compare");
    expect(directLink.getAttribute("title")).toBe(`Compare main...${HEAD.slice(0, 7)} on GitHub`);
  });

  test("omits the review link when task and messageSeq are absent, and omits both links when summary is unavailable", async () => {
    const onlySc = renderShipBanner(makeSummary({ sourceControlKey: null }), {
      itemOverrides: { task: null, messageSeq: null },
    });
    await onlySc.findByTestId("ship-path-line");
    expect(onlySc.getByTestId("ship-source-control-link")).toBeTruthy();
    expect(onlySc.queryByTestId("ship-jump-to-review")).toBeNull();
    cleanup();

    const none = renderShipBanner(null, { itemOverrides: { task: null, messageSeq: null } });
    // Later still closes the row, and neither ship link renders.
    expect(await none.findByRole("button", { name: "Remind me later" })).toBeTruthy();
    expect(none.queryByTestId("ship-source-control-link")).toBeNull();
    expect(none.queryByTestId("ship-jump-to-review")).toBeNull();
  });
});

test("native task links retain the pinned compare target and name Linear", async () => {
  const taskUrl = "https://linear.app/acme/issue/NEW-185";
  const slot = renderShipBanner(makeSummary({ path: "direct", pr: null, taskUrl }), {
    itemOverrides: { task: "NEW-185", taskUrl },
  });
  const link = await slot.findByTestId("ship-jump-to-review");
  expect(link.getAttribute("href")).toBe(taskUrl);
  expect(link.getAttribute("title")).toBe("Open NEW-185 in Linear");
  expect((await slot.findByTestId("ship-source-control-link")).getAttribute("href")).toContain(
    "/compare/",
  );
});
test("excluded native history keeps the change link without a legacy review link", async () => {
  const slot = renderShipBanner(makeSummary({ path: "direct", pr: null, taskUrl: null }), {
    itemOverrides: { taskUrl: null },
  });
  await slot.findByTestId("ship-source-control-link");
  expect(slot.queryByTestId("ship-jump-to-review")).toBeNull();
});

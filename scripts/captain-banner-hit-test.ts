// Run with an empty thread on a disposable BB test instance that has Captain and Monokai installed.
// bun scripts/captain-banner-hit-test.ts <test-thread-url> [screenshot-directory]
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserContext, ElementHandle, Locator, Page } from "playwright";
import { launchScreenshotBrowser } from "./plugin-screenshot-runtime";

const [threadUrl, outputDir] = process.argv.slice(2);
assert(threadUrl, "Pass the URL of a thread on a disposable BB test instance");
const url = new URL(threadUrl);
assert.equal(url.hostname, "127.0.0.1", "Use a local test instance");
const captainId = /\/threads\/(thr_[\w-]+)$/u.exec(url.pathname)?.[1];
assert(captainId, "Use a thread URL");

const shortDetail = "Use the shared cache.";
const longAskTitle = "Choose the rollout strategy for the workspace notification cache migration";
const longOptions = [
  "Roll out in small waves with a rollback checkpoint after each batch",
  "Switch every workspace immediately",
  "WorkspaceNotificationCacheCompatibilityCheck",
  "Keep the old cache until the migration is verified",
];
const longCommand = `bun run captain --project ${"workspace/".repeat(24)}config.json`;
const diagram = "```mermaid\nflowchart LR\n  A[Proposed] --> B[Approved]\n```";
const longDetail = [
  "The first line explains the choice.",
  "The second line describes the tradeoff.",
  "The third line gives the context.",
  "[Visible link](https://example.com) in the fourth line.",
  "The fifth line.",
  "The sixth line is clipped until expanded.",
].join("\n\n");
const planDetail = [
  "1. Add `activeTasks` RPC querying only `in_progress` and `in_review`.",
  "2. Add dedicated `activeTasksTag` watch loop so backlog/todo edits stay silent.",
  "3. Surface loading, error, and incomplete owner states with Retry in the banner.",
  "4. Keep the phone header toggle tappable and open Overview instead of expanding inline.",
].join("\n");
const activeTasksFixture = [
  {
    key: "BBP-165",
    title: "Fix mobile banner toggle hit area",
    status: "in_progress",
    ready: false,
    crew: { threadId: "thr_crew_1", role: "Implement", state: "errored" },
    updatedAt: Date.now() - 10_000,
  },
  {
    key: "BBP-164",
    title: "Account pooler retry backoff",
    status: "in_progress",
    ready: false,
    crew: { threadId: "thr_crew_2", role: "Implement", state: "needs-input" },
    updatedAt: Date.now() - 20_000,
  },
  {
    key: "BBP-158",
    title: "Captain banner ship ask layout",
    status: "in_review",
    ready: false,
    crew: { threadId: "thr_crew_3", role: "Review", state: "working" },
    updatedAt: Date.now() - 30_000,
  },
  {
    key: "BBP-161",
    title: "Audit composer banner stylesheets",
    status: "in_review",
    ready: true,
    crew: null,
    updatedAt: Date.now() - 40_000,
  },
];

const shipHead = "99067ca2ac4a992b01eaef221a8728122aad0213";
const ship14Files = Array.from({ length: 14 }, (_, i) => ({
  path: `plugins/captain/src/module-${i + 1}/file-${i + 1}.ts`,
  previousPath: null,
  status: i % 3 === 0 ? "added" : "modified",
  additions: 12 + i * 3,
  deletions: i % 3 === 0 ? 0 : 4 + i,
  binary: false,
}));
const shipSummaryFixture = {
  path: "pr",
  head: shipHead,
  mergeBase: "1111111111111111111111111111111111111111",
  targetBranch: "main",
  repo: "get-bb/bb-plugins",
  crewBranch: "scott/pr-212",
  pr: {
    number: 212,
    title: "Stacked PR card with full review data",
    url: "https://github.com/get-bb/bb-plugins/pull/212",
    state: "open",
    baseBranch: "main",
    headSha: shipHead,
  },
  verdict: "passed",
  reviewRounds: 2,
  note: null,
  commits: [
    { sha: shipHead, subject: "feat(captain): render stacked PR card" },
    {
      sha: "4c10e981bc2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f",
      subject: "test(captain): cover 14-file diff",
    },
  ],
  commitsTruncated: false,
  files: ship14Files,
  filesTruncated: false,
  totalAdditions: ship14Files.reduce((sum, f) => sum + f.additions, 0),
  totalDeletions: ship14Files.reduce((sum, f) => sum + f.deletions, 0),
  checks: {
    status: "passed",
    passed: 4,
    pending: 0,
    failed: 0,
    total: 4,
    items: [{ name: "Test", state: "passed", url: null }],
  },
  checksCapturedAt: Date.now() - 30_000,
  checksStale: false,
  headMoved: null,
  unavailableReason: null,
  diffAvailable: true,
};
const shipPreviewFixture = {
  path: shipSummaryFixture.path,
  head: shipSummaryFixture.head,
  targetBranch: shipSummaryFixture.targetBranch,
  pr: shipSummaryFixture.pr,
  verdict: shipSummaryFixture.verdict,
  reviewRounds: shipSummaryFixture.reviewRounds,
  commitCount: shipSummaryFixture.commits.length,
  commitsTruncated: false,
  fileCount: shipSummaryFixture.files.length,
  filesTruncated: false,
  totalAdditions: shipSummaryFixture.totalAdditions,
  totalDeletions: shipSummaryFixture.totalDeletions,
  checks: shipSummaryFixture.checks,
  checksCapturedAt: shipSummaryFixture.checksCapturedAt,
  checksStale: false,
  headMoved: null,
  unavailableReason: null,
  diffAvailable: true,
};

async function mockAskInvalidation(context: BrowserContext) {
  const invalidate = Promise.withResolvers<() => void>();
  await context.routeWebSocket(
    (socketUrl) => socketUrl.pathname === "/ws",
    (socket) => {
      socket.connectToServer();
      invalidate.resolve(() =>
        socket.send(
          JSON.stringify({
            type: "changed",
            entity: "plugin",
            pluginId: "captain",
            tags: [`asks:${captainId}`],
          }),
        ),
      );
    },
  );
  return async () => (await invalidate.promise)();
}

function seedAskItems(
  name: string,
  ask: Record<string, unknown> & { since: number },
  nextAsk: Record<string, unknown>,
  hasNextAsk: boolean,
) {
  if (name === "clear") return [];
  let primary = ask;
  if (name === "ship" || name === "ship-14" || name === "ship-in-progress") {
    primary = {
      ...ask,
      askKind: "ship",
      text: "Ship PR #212 · Stacked PR card",
      options: ["Ship", "Hold"],
      head: shipHead,
      verdict: "passed",
      shipPath: "pr",
      ship: shipPreviewFixture,
    };
  } else if (name === "plan-in-progress") {
    primary = {
      ...ask,
      askKind: "decision",
      text: "Approve the plan · Narrow Captain banner activeTasks read",
      options: ["Approve", "Revise"],
      task: "BBP-162",
    };
  } else if (name === "mobile-queue") {
    primary = { ...ask, text: longAskTitle, options: longOptions };
  }
  const items: Record<string, unknown>[] = [primary];
  if (name === "mobile-queue") {
    const mobileTitles = [
      "Confirm the migration window for accounts with queued notifications",
      "Select the rollback strategy for accounts with overdue workspace digests",
      "Choose the alert threshold while migrating the notification cache",
      "Pick the next environment for the workspace notification cache experiment",
    ];
    for (const [index, text] of mobileTitles.entries()) {
      items.push({
        ...ask,
        id: `m${index}`,
        key: `ask:m${index}`,
        text,
        since: ask.since + index + 1,
      });
    }
  }
  if (name === "link" || name === "parallel") {
    items.push(
      { ...ask, id: "a2", key: "ask:a2", text: "Board column order", since: ask.since + 1 },
      { ...ask, id: "a3", key: "ask:a3", text: "Stacked PR card", since: ask.since + 2 },
    );
  }
  if (hasNextAsk) items.push(nextAsk);
  return items;
}

async function seed(context: BrowserContext, name: string, detail: string) {
  await context.addInitScript(
    (mode) => {
      localStorage.setItem("bb.onboarding.seen", "1");
      localStorage.setItem("bb.theme", mode);
    },
    name === "ship" ? "light" : "dark",
  );
  const ask = {
    kind: "ask",
    key: "ask:a1",
    id: "a1",
    askKind: "decision",
    text: "Pick a cache backend",
    detail,
    options: ["Redis", "SQLite", "No cache"],
    task: "FIXTURE-1",
    since: Date.now(),
    answer: null,
    snoozedUntil: null,
    skipOrder: null,
  };
  const nextAsk = {
    ...ask,
    id: "a2",
    key: "ask:a2",
    text: "Board column order",
    options: ["Keep task order", "Sort by name"],
    since: ask.since + 1,
  };
  const sendFixture = name.startsWith("send-");
  const hasNextAsk = name === "send-next" || name === "send-revisit";
  const invalidateAsks = sendFixture ? await mockAskInvalidation(context) : undefined;
  const captainReads: Record<string, unknown> = {
    captains: { ids: [captainId] },
    asks: { items: seedAskItems(name, ask, nextAsk, hasNextAsk) },
    crew: { items: [] },
    crewThreads: { threads: [] },
    activeTasks: {
      tasks: name === "ship-in-progress" || name === "plan-in-progress" ? activeTasksFixture : [],
      total:
        name === "ship-in-progress" || name === "plan-in-progress" ? activeTasksFixture.length : 0,
      truncated: false,
      unavailable: [],
      owners: "ready",
      crewError: null,
    },
    tasks: {
      tasks: name === "ship-in-progress" || name === "plan-in-progress" ? activeTasksFixture : [],
      total:
        name === "ship-in-progress" || name === "plan-in-progress" ? activeTasksFixture.length : 0,
      truncated: false,
      unavailable: [],
      owners: "ready",
      crewError: null,
    },
    drive: { total: 0, truncated: false, files: [], folder: null },
    shipReview: { summary: shipSummaryFixture, unavailableReason: null },
  };
  const answer = Promise.withResolvers<void>();
  const refresh = Promise.withResolvers<void>();
  const submissions: { askId: string; answer: string }[] = [];
  await context.route(`${url.origin}/api/v1/plugins/captain/rpc/*`, async (route) => {
    const method = new URL(route.request().url()).pathname.split("/").at(-1);
    if (method === "resolveAsk" && invalidateAsks) {
      submissions.push(route.request().postDataJSON());
      await answer.promise;
      await route.fulfill({
        json: {
          ok: true,
          result: { state: "answered", warnings: [] },
        },
      });
      await invalidateAsks();
    } else if (method === "asks" && sendFixture && submissions.length > 0) {
      await refresh.promise;
      const items = hasNextAsk ? [nextAsk] : [];
      await route.fulfill({ json: { ok: true, result: { items } } });
    } else if (method === "resolveAsk" && name === "parallel") {
      await answer.promise;
      await route.fulfill({
        json: {
          ok: true,
          result: { state: "undelivered", warnings: ["First answer was recorded"] },
        },
      });
    } else if (method && Object.hasOwn(captainReads, method)) {
      await route.fulfill({ json: { ok: true, result: captainReads[method] } });
    } else {
      await route.abort("blockedbyclient");
    }
  });
  return { releaseAnswer: answer.resolve, releaseRefresh: refresh.resolve, submissions };
}

async function assertSendFocus(
  page: Page,
  banner: Locator,
  name: string,
  { releaseAnswer, releaseRefresh, submissions }: Awaited<ReturnType<typeof seed>>,
  screenshot?: string,
) {
  const input = banner.getByRole("textbox", { name: "Your answer" });
  const send = banner.getByRole("button", { name: "Send", exact: true });
  await banner.getByRole("button", { name: "Other…" }).click();
  await input.fill("Use the shared cache");
  const sent = page.waitForRequest((request) => request.url().endsWith("/rpc/resolveAsk"));
  if (name === "send-last") {
    await send.click();
  } else {
    await page.keyboard.press("Tab");
    assert.ok(await send.evaluate((node) => node === document.activeElement));
    await page.keyboard.press("Enter");
  }
  await sent;
  const next = banner.getByRole("tab", { name: /Board column order/u });
  if (name === "send-revisit") {
    const first = banner.getByRole("tab", { name: /Pick a cache backend/u });
    await page.keyboard.press("Shift+Tab");
    assert.ok(await first.evaluate((node) => node === document.activeElement));
    await page.keyboard.press("ArrowRight");
    assert.ok(await next.evaluate((node) => node === document.activeElement));
    assert.ok(await banner.getByRole("button", { name: "Sort by name" }).isEnabled());
    await page.keyboard.press("ArrowLeft");
    assert.ok(await first.evaluate((node) => node === document.activeElement));
    await banner.getByText("Sending…", { exact: true }).waitFor();
    assert.equal(await banner.getByRole("button", { name: "SQLite" }).count(), 0);
    await page.keyboard.press("2");
    assert.equal(submissions.length, 1);
  } else if (name === "send-away") {
    await page.keyboard.press("Tab");
    assert.ok(
      await banner.evaluate(
        (node) =>
          document.activeElement !== document.body && !node.contains(document.activeElement),
      ),
    );
  } else {
    assert.ok(
      await input.evaluate((node) => node === document.activeElement),
      "the pending editor retains focus after Send",
    );
  }
  const outside = name === "send-away" ? await page.locator(":focus").elementHandle() : null;
  const refresh = page.waitForRequest((request) => request.url().endsWith("/rpc/asks"));
  releaseAnswer();
  await refresh;
  if (name === "send-revisit") {
    await banner.getByRole("button", { name: "Sort by name" }).waitFor();
    assert.equal(await banner.getByRole("button", { name: "SQLite" }).count(), 0);
  }
  const refreshed = page.waitForResponse((response) => response.url().endsWith("/rpc/asks"));
  releaseRefresh();
  await refreshed;
  await assertFocusAfterRefresh(page, banner, name, outside, screenshot);
}

async function assertFocusAfterRefresh(
  page: Page,
  banner: Locator,
  name: string,
  outside: ElementHandle | null,
  screenshot?: string,
) {
  if (name === "send-next" || name === "send-revisit") {
    await banner.getByRole("tab", { name: /Pick a cache backend/u }).waitFor({ state: "detached" });
    await banner.getByText("Board column order", { exact: true }).waitFor();
    assert.equal(
      await banner.evaluate((node) => node === document.activeElement),
      true,
      "the banner owns focus when one ask remains after the first ask is removed",
    );
    if (screenshot) await page.screenshot({ path: screenshot });
    const nextAnswer = page.waitForRequest((request) => request.url().endsWith("/rpc/resolveAsk"));
    await page.keyboard.press("2");
    assert.deepEqual((await nextAnswer).postDataJSON(), { askId: "a2", answer: "Sort by name" });
  } else {
    const clear = page.getByText("All clear", { exact: true });
    await clear.waitFor();
    assert.ok(
      outside
        ? await outside.evaluate((node) => node === document.activeElement)
        : await clear.evaluate(
            (node) => document.activeElement === node.closest("[data-bb-plugin='captain']"),
          ),
      "the final refresh preserves focus on the banner or the control the user moved to",
    );
    if (screenshot) await page.screenshot({ path: screenshot });
  }
}

async function assertSeparateHitAreas(banner: Locator) {
  const more = banner.getByRole("button", { name: "More", exact: true });
  await more.waitFor();
  const hits = await banner.evaluate((node) => {
    const preview = node.querySelector<HTMLElement>("[data-detail-box]")!;
    const link = preview.querySelector("a")!;
    const button = [...node.querySelectorAll("button")].find(
      (entry) => entry.textContent?.trim() === "More",
    )!;
    function hit(element: HTMLElement) {
      const { left, top, width, height } = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(left + width / 2, top + height / 2));
    }
    return {
      link: hit(link),
      more: hit(button),
      separate: button.getBoundingClientRect().top >= preview.getBoundingClientRect().bottom,
      fadeClipped:
        getComputedStyle(preview.parentElement!, "::after").pointerEvents === "none" &&
        parseFloat(getComputedStyle(preview.parentElement!, "::after").height) <=
          preview.clientHeight,
    };
  });
  assert.deepEqual(hits, { link: true, more: true, separate: true, fadeClipped: true });
  await more.click();
  await banner.getByRole("button", { name: "Less", exact: true }).click();
}

async function assertBalancedPadding(banner: Locator) {
  const insets = await banner
    .locator('[role="tabpanel"], [id$="-panel"]')
    .first()
    .evaluate((panel) => {
      const content = (panel.querySelector("[data-detail-box]") ??
        panel.querySelector('[data-testid="captain-ship-ask"]'))!.getBoundingClientRect();
      const lead = panel.firstElementChild!.getBoundingClientRect();
      const frame = panel.getBoundingClientRect();
      return [lead.left - frame.left, frame.right - content.right];
    });
  assert.ok(Math.abs(insets[0]! - insets[1]!) < 1, `Panel insets differ: ${insets}`);
}

async function assertInlineOther(banner: Locator, mobile: boolean, screenshot?: string) {
  const other = banner.getByRole("button", { name: "Other…" });
  const later = banner.locator('button[aria-keyshortcuts="L"]');
  assert.equal(
    await later.evaluate((button) => button.nextElementSibling?.getAttribute("aria-label")),
    "Other…",
  );
  assert.equal(await other.locator("svg[aria-hidden=true]").count(), 1);
  const row = banner.locator("[data-captain-answer-row]");
  const before = await row.boundingBox();
  await other.click();
  const input = banner.getByRole("textbox", { name: "Your answer" });
  await input.fill("Keep task order");
  assert.equal(await input.evaluate((node) => node === document.activeElement), true);
  if (!mobile) assert.deepEqual(await row.boundingBox(), before);
  assert.equal(await later.count(), 0);
  if (screenshot) await banner.screenshot({ path: screenshot });
  await input.press("Escape");
  assert.equal(await other.evaluate((node) => node === document.activeElement), true);

  for (const selector of mobile
    ? ['[role="tablist"]']
    : ['[role="tablist"]', "[data-captain-answers]"]) {
    const state = await banner.locator(selector).evaluate((node) => {
      const { scrollbarWidth, overflowX } = getComputedStyle(node);
      const canScroll = node.scrollWidth > node.clientWidth;
      const previous = node.scrollLeft;
      if (canScroll) node.scrollLeft = previous === 0 ? 20 : 0;
      return { scrollbarWidth, overflowX, scrolls: !canScroll || node.scrollLeft !== previous };
    });
    assert.deepEqual(state, { scrollbarWidth: "none", overflowX: "auto", scrolls: true });
  }
}

async function assertUniformTabHeights(tabs: Locator) {
  const heights = await tabs.evaluateAll((nodes) =>
    nodes.map((node) => Math.round(node.getBoundingClientRect().height)),
  );
  const first = heights[0] ?? 0;
  assert.ok(
    heights.length === 5 && first >= 44 && heights.every((height) => height === first),
    `expected 5 uniform >=44px tab heights, got ${JSON.stringify(heights)}`,
  );
}

async function assertMobileQueue(banner: Locator, screenshot?: string) {
  const strip = banner.getByRole("tablist");
  const tabs = strip.getByRole("tab");
  assert.equal(await tabs.count(), 5);
  const firstTab = strip.getByRole("tab", { name: new RegExp(longAskTitle, "u") });
  const tabLabel = firstTab.getByText(longAskTitle, { exact: true });
  assert.ok(
    await tabLabel.evaluate((node) => {
      const style = getComputedStyle(node);
      return (
        style.webkitLineClamp === "2" &&
        node.clientHeight <= 2 * Number.parseFloat(style.lineHeight) &&
        node.scrollHeight > node.clientHeight
      );
    }),
    "the long tab label uses at most two lines and keeps its full accessible name",
  );
  assert.ok(
    await banner.getByRole("tabpanel").getByText(longAskTitle, { exact: true }).isVisible(),
  );
  await assertUniformTabHeights(tabs);
  assert.ok(
    await strip.evaluate((node) => node.scrollWidth > node.clientWidth),
    "only the tab strip scrolls horizontally",
  );
  assert.ok(
    await banner.evaluate((node) => {
      const strip = node.querySelector('[role="tablist"]');
      const panel = node.querySelector('[role="tabpanel"]');
      return (
        node.scrollWidth === node.clientWidth &&
        strip &&
        panel &&
        strip.getBoundingClientRect().bottom <= panel.getBoundingClientRect().top
      );
    }),
    "the queue fits the banner and the tabs sit above the panel",
  );
  const choices = banner.locator("[data-captain-answers]");
  assert.equal(await choices.getByRole("button").count(), 4);
  assert.equal(
    await choices.evaluate((node) => node.scrollWidth === node.clientWidth),
    true,
    "all choices fit without horizontal scrolling",
  );
  const gridBounds = await choices.boundingBox();
  assert.ok(gridBounds);
  assert.ok(
    await banner.evaluate((node) => {
      const bounds = node.getBoundingClientRect();
      const viewport = window.visualViewport;
      const top = viewport?.offsetTop ?? 0;
      return bounds.top >= top && bounds.bottom <= top + (viewport?.height ?? innerHeight) + 1;
    }),
    "the whole banner fits within the viewport height",
  );
  const positions: { x: number; y: number; width: number; height: number }[] = [];
  for (const label of longOptions) {
    const choice = choices.getByRole("button", { name: new RegExp(label, "u") });
    const labelSpan = choice.getByText(label, { exact: true });
    const fit = await labelSpan.evaluate((node) => {
      const button = node.closest("button")!;
      const labelBounds = node.getBoundingClientRect();
      const buttonBounds = button.getBoundingClientRect();
      const visibleTop = buttonBounds.top + button.clientTop;
      const visibleBottom = visibleTop + button.clientHeight;
      return {
        horizontal: node.scrollWidth <= node.clientWidth,
        vertical:
          node.scrollHeight <= node.clientHeight &&
          labelBounds.top >= visibleTop - 1 &&
          labelBounds.bottom <= visibleBottom + 1,
      };
    });
    assert.ok(fit.horizontal, `answer label is horizontally clipped: ${label}`);
    assert.ok(fit.vertical, `answer label is vertically clipped: ${label}`);
    const bounds = await choice.boundingBox();
    assert.ok(bounds && bounds.width >= 44 && bounds.height >= 44, `44 px target: ${label}`);
    positions.push(bounds);
    assert.ok(
      bounds.x >= gridBounds.x &&
        bounds.y >= gridBounds.y &&
        bounds.x + bounds.width <= gridBounds.x + gridBounds.width &&
        bounds.y + bounds.height <= gridBounds.y + gridBounds.height,
      `answer button fits within the grid: ${label}`,
    );
  }
  const [topLeft, topRight, bottomLeft, bottomRight] = positions;
  assert.ok(
    topLeft &&
      topRight &&
      bottomLeft &&
      bottomRight &&
      topLeft.y === topRight.y &&
      bottomLeft.y === bottomRight.y &&
      topLeft.x === bottomLeft.x &&
      topRight.x === bottomRight.x &&
      topLeft.x + topLeft.width <= topRight.x &&
      topLeft.y + Math.max(topLeft.height, topRight.height) <= bottomLeft.y,
    "answers form a 2×2 grid",
  );
  for (const option of await choices.getByRole("button").all()) await option.tap({ trial: true });
  if (screenshot) await banner.page().screenshot({ path: screenshot });
  await tabs.last().tap();
  assert.equal(await tabs.last().getAttribute("aria-selected"), "true");
  await assertInlineOther(banner, true);
}

async function assertParallelAnswer(page: Page, banner: Locator, release: () => void) {
  const input = banner.getByRole("textbox", { name: "Your answer" });
  const other = banner.getByRole("button", { name: "Other…" });
  await other.click();
  await input.fill("Shared cache, with a fallback");
  const pending = page.waitForRequest((request) => request.url().endsWith("/rpc/resolveAsk"));
  await input.press("Enter");
  await pending;
  assert.equal(await input.evaluate((field: HTMLInputElement) => field.readOnly), true);

  await banner.getByRole("tab", { name: /Board column order/u }).click();
  await other.click();
  assert.equal(await input.isEditable(), true);
  await input.fill("Keep task order");
  const response = page.waitForResponse((result) => result.url().endsWith("/rpc/resolveAsk"));
  release();
  await response;
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  assert.equal(await input.evaluate((field) => field === document.activeElement), true);
  assert.equal(await input.inputValue(), "Keep task order");
  assert.equal(await banner.getByText("First answer was recorded").count(), 0);

  await input.press("Enter");
  await input.waitFor({ state: "detached" });
  await banner.getByText("Stacked PR card", { exact: true }).waitFor();
  assert.equal(await banner.evaluate((node) => node === document.activeElement), true);
}

async function assertDisclosure(banner: Locator, name: string) {
  const more = banner.getByRole("button", { name: "More", exact: true });
  const preview = banner.locator("[data-detail-box]");
  await more.click();
  await banner.getByRole("button", { name: "Less", exact: true }).waitFor();
  if (name === "mermaid") {
    await preview.locator("svg").filter({ hasText: "Approved" }).waitFor();
  } else if (name === "command") {
    const code = preview.locator("pre");
    assert.equal((await code.textContent())?.trim(), longCommand);
    assert.equal(
      await code.evaluate((node) => {
        node.scrollLeft = node.scrollWidth;
        return node.scrollLeft > 0;
      }),
      true,
    );
  } else {
    await preview.getByText("bun test", { exact: true }).waitFor();
  }
}

async function assertPhoneInProgressToggle(
  page: Page,
  banner: Locator,
  expectedCount: number,
  checkPlanClamp: boolean,
  screenshots?: { page: string; banner: string },
) {
  const toggle = banner.getByRole("button", {
    name: new RegExp(`${expectedCount} in progress`, "u"),
  });
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), null);
  assert.equal(await toggle.getAttribute("aria-controls"), null);
  const hitCheck = await toggle.evaluate((button) => {
    const rect = button.getBoundingClientRect();
    const inset = 6;
    const points: [number, number][] = [
      [rect.left + rect.width / 2, rect.top + rect.height / 2],
      [rect.left + inset, rect.top + inset],
      [rect.right - inset, rect.top + inset],
      [rect.left + inset, rect.bottom - inset],
      [rect.right - inset, rect.bottom - inset],
    ];
    const hits = points.filter(([x, y]) => {
      const target = document.elementFromPoint(x, y);
      return target !== null && button.contains(target);
    }).length;
    return { width: rect.width, height: rect.height, top: rect.top, hits, total: points.length };
  });
  assert.ok(
    hitCheck.width >= 44 && hitCheck.height >= 44 && hitCheck.hits === hitCheck.total,
    `in-progress toggle must be >=44px and fully tappable (5/5 hit points): ${JSON.stringify(hitCheck)}`,
  );
  await toggle.tap({ trial: true });
  if (checkPlanClamp) {
    const planClip = await banner.locator("[data-plan-preview]").evaluate((preview) => {
      const clamped = preview.firstElementChild as HTMLElement | null;
      if (!clamped) return { ok: false, reason: "missing markdown root" };
      const style = getComputedStyle(clamped);
      const boxBottom = clamped.getBoundingClientRect().bottom;
      const walker = document.createTreeWalker(clamped, NodeFilter.SHOW_TEXT);
      let partialLine: { text: string; top: number; bottom: number; boxBottom: number } | null =
        null;
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        if (!node.textContent?.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) {
          if (rect.height < 2) continue;
          if (rect.top < boxBottom - 1 && rect.bottom > boxBottom + 1.5) {
            partialLine = {
              text: node.textContent.trim(),
              top: Math.round(rect.top * 10) / 10,
              bottom: Math.round(rect.bottom * 10) / 10,
              boxBottom: Math.round(boxBottom * 10) / 10,
            };
            break;
          }
        }
        if (partialLine) break;
      }
      return {
        ok: Number(style.webkitLineClamp) > 0 && partialLine === null,
        webkitLineClamp: style.webkitLineClamp,
        partialLine,
      };
    });
    assert.ok(planClip.ok, `plan preview must clamp on whole lines: ${JSON.stringify(planClip)}`);
  }
  if (screenshots) {
    await page.screenshot({ path: screenshots.page });
    await banner.screenshot({ path: screenshots.banner });
  }
  await toggle.tap();
  assert.equal(await banner.getByTestId("captain-in-progress-list").count(), 0);
  await page.getByTestId("captain-overview").waitFor();
}

const modes = [
  { name: "desktop", width: 1096, height: 780, mobile: false, top: 0, bottom: 0 },
  { name: "393-safe-area", width: 393, height: 852, mobile: true, top: 59, bottom: 34 },
  { name: "393-no-insets", width: 393, height: 852, mobile: true, top: 0, bottom: 0 },
  { name: "390-safe-area", width: 390, height: 844, mobile: true, top: 47, bottom: 34 },
  { name: "430-safe-area", width: 430, height: 932, mobile: true, top: 59, bottom: 34 },
];
const browser = await launchScreenshotBrowser();
try {
  if (outputDir) await mkdir(outputDir, { recursive: true });
  for (const mode of modes) {
    const cases = [
      ["link", longDetail],
      ["short", shortDetail],
      ["mermaid", diagram],
      ["code", "```sh\nbun test\n```"],
      ...(mode.mobile
        ? [
            ["command", `\`\`\`sh\n${longCommand}\n\`\`\``],
            ["mobile-queue", shortDetail],
            ["ship-14", shortDetail],
            ["ship-in-progress", shortDetail],
            ["plan-in-progress", planDetail],
          ]
        : []),
      ...(!mode.mobile
        ? [
            ["ship", "`branch → main`\n\nReview passed."],
            ["clear", ""],
            ["parallel", shortDetail],
            ["send-last", shortDetail],
            ["send-away", shortDetail],
          ]
        : []),
      ...(!mode.mobile || mode.name === "390-safe-area"
        ? [
            ["send-next", shortDetail],
            ["send-revisit", shortDetail],
          ]
        : []),
    ];
    for (const [name, detail] of cases) {
      assert(name !== undefined && detail !== undefined);
      const context = await browser.newContext({
        viewport: { width: mode.width, height: mode.height },
        deviceScaleFactor: mode.mobile ? 3 : 1,
        colorScheme: "dark",
        isMobile: mode.mobile,
        hasTouch: mode.mobile,
      });
      try {
        const fixture = await seed(context, name, detail);
        const page = await context.newPage();
        if (mode.mobile) {
          const cdp = await context.newCDPSession(page);
          await cdp.send("Emulation.setSafeAreaInsetsOverride", {
            insets: { top: mode.top, bottom: mode.bottom, left: 0, right: 0 },
          });
        }
        await page.goto(url.href);
        await page.waitForFunction(
          (dark) => document.documentElement.classList.contains("dark") === dark,
          name !== "ship",
        );
        if (name === "clear") {
          await page.getByText("All clear", { exact: true }).waitFor();
          if (outputDir)
            await page
              .getByText("All clear", { exact: true })
              .locator("..")
              .screenshot({ path: join(outputDir, "all-clear.png") });
          await page.getByRole("button", { name: "Overview", exact: true }).click();
          await page.getByTestId("captain-overview").waitFor();
          console.log("desktop All clear opened Overview");
          continue;
        }
        const banner = page.getByTestId("captain-needs-you");
        await banner.waitFor();
        if (name === "link") {
          await assertSeparateHitAreas(banner);
          await assertBalancedPadding(banner);
          await assertInlineOther(
            banner,
            mode.mobile,
            outputDir ? join(outputDir, `${mode.name}-other.png`) : undefined,
          );
        } else if (name === "mobile-queue") {
          await assertMobileQueue(
            banner,
            outputDir ? join(outputDir, `${mode.name}-answer-grid.png`) : undefined,
          );
        } else if (name === "ship" || name === "ship-14") {
          await banner.getByTestId("captain-ship-ask").waitFor();
          await assertBalancedPadding(banner);
          if (name === "ship-14") {
            assert.ok(
              await banner.evaluate((node) => {
                const bounds = node.getBoundingClientRect();
                const viewport = window.visualViewport;
                const top = viewport?.offsetTop ?? 0;
                return (
                  bounds.top >= top && bounds.bottom <= top + (viewport?.height ?? innerHeight) + 1
                );
              }),
              "14-file ship banner fits within the phone viewport height",
            );
            const shipBox = await banner.getByRole("button", { name: /^Ship\b/u }).boundingBox();
            const laterBox = await banner.locator('button[aria-keyshortcuts="L"]').boundingBox();
            assert.ok(
              shipBox && laterBox && Math.abs(shipBox.y - laterBox.y) < 4,
              "Remind me later stays on the same row as Ship on a phone",
            );
          }
        } else if (name === "ship-in-progress" || name === "plan-in-progress") {
          if (name === "ship-in-progress") await banner.getByTestId("captain-ship-ask").waitFor();
          await assertPhoneInProgressToggle(
            page,
            banner,
            activeTasksFixture.length,
            name === "plan-in-progress",
            outputDir
              ? {
                  page: join(outputDir, `${mode.name}-${name}.png`),
                  banner: join(outputDir, `${mode.name}-${name}-banner.png`),
                }
              : undefined,
          );
          console.log(`${mode.name} ${name} passed`);
          continue;
        } else if (name === "parallel") {
          await assertParallelAnswer(page, banner, fixture.releaseAnswer);
        } else if (name.startsWith("send-")) {
          await assertSendFocus(
            page,
            banner,
            name,
            fixture,
            outputDir ? join(outputDir, `${mode.name}-${name}.png`) : undefined,
          );
          console.log(`${mode.name} ${name} passed`);
          continue;
        } else if (name === "short") {
          await banner.getByText(shortDetail, { exact: true }).waitFor();
          await page.evaluate(
            () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
          );
          assert.equal(await banner.getByRole("button", { name: "More", exact: true }).count(), 0);
          assert.equal(await banner.locator("[data-preview-fade]").count(), 0);
        } else {
          await assertDisclosure(banner, name);
        }
        if (mode.mobile) {
          const dimensions = await banner.evaluate((node) => {
            const insets = document.createElement("div");
            insets.style.cssText =
              "position:absolute;padding-top:env(safe-area-inset-top);padding-bottom:env(safe-area-inset-bottom)";
            document.body.append(insets);
            const style = getComputedStyle(insets);
            const result = {
              width: innerWidth,
              top: parseFloat(style.paddingTop),
              bottom: parseFloat(style.paddingBottom),
              touch: matchMedia("(pointer: coarse)").matches,
              // BB owns the controls inside the SDK Markdown component.
              targets: [...node.querySelectorAll("button")]
                .filter(
                  (button) =>
                    !button.closest("[data-detail-box]") &&
                    button.offsetWidth > 0 &&
                    button.offsetHeight > 0,
                )
                .every((button) => button.offsetHeight >= 44 && button.offsetWidth >= 44),
            };
            insets.remove();
            return result;
          });
          assert.deepEqual(dimensions, {
            width: mode.width,
            top: mode.top,
            bottom: mode.bottom,
            touch: true,
            targets: true,
          });
        }
        if (outputDir) {
          await page.screenshot({ path: join(outputDir, `${mode.name}-${name}.png`) });
          await banner.screenshot({ path: join(outputDir, `${mode.name}-${name}-banner.png`) });
        }
        console.log(`${mode.name} ${name} passed`);
      } finally {
        await context.close();
      }
    }
  }
} finally {
  await browser.close();
}

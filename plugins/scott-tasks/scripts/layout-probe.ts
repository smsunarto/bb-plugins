#!/usr/bin/env bun
/**
 * Rendered-geometry checks for Tasks' loading states (BBP-246). Each probe opens a page cold in a
 * real browser, holds one plugin RPC, measures elements, lets the RPC go (or fail), and measures
 * them again: an element that moved or resized fails the probe. Run it against a test instance
 * seeded with the shapes the probes name (the seed is below).
 *
 *   bun plugins/scott-tasks/scripts/layout-probe.ts --cdp <ws-url> --base <http://127.0.0.1:PORT>
 *     [--out <dir>] [--only <probe-name>]... [--sweep]
 *
 * `--sweep` runs a wider check instead: on the task page, All tasks, and the project list, at
 * desktop and phone sizes, it holds each plugin read the page makes, one at a time, then answers
 * it or fails it (every later call too), and fails when any control already on screen moved.
 *
 * `--cdp` is a Chromium DevTools URL, such as `agent-browser --session <id> get cdp-url`; each
 * probe opens a fresh browser context there, so other tabs cannot feed it remembered data.
 *
 * A manual check, not part of CI. Seed the instance first (`bb` routed to the test server):
 *
 *   bb tasks project create --name Webapp --prefix WEB
 *   for i in 1 2 3 4 5; do bb tasks create --project WEB --title "Task $i"; done
 *   for n in UX "Platform Engineering" "Mobile Accessibility" "Release Verification"; do
 *     bb tasks label create --project WEB --name "$n"; done
 *   bb tasks update WEB-3 --add-label UX,"Platform Engineering","Mobile Accessibility","Release Verification"
 *   three presets: bb tasks preset create --name … (any three)
 *   bb tasks project create --name Big --prefix BIG
 *   for i in $(seq 1 113); do bb tasks create --project BIG --title "Big task $i"; done `--out` keeps each probe's held and
 * settled screenshots. Exits 1 when a probe fails.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type Page, type Route } from "playwright";

type Device = "desktop" | "phone";

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Probe {
  name: string;
  /** What the probe stands for, and the seed it needs. */
  about: string;
  device: Device;
  path: string;
  /** The plugin RPC to hold, and which of its calls (by request body) when not every one. */
  hold: { method: string; when?: (body: string) => boolean; fail?: boolean };
  /** Shown while the RPC is held, before the first measure. */
  heldReady: string;
  /** Shown once the RPC has answered, before the second measure; or gone, with `settledGone`. */
  settled: string;
  settledGone?: boolean;
  /** Elements that must not move or resize, by Playwright selector. */
  targets: Record<string, string>;
  /** Targets whose text changes as it loads, so only their start (x, y) must hold. */
  textTargets?: string[];
  /** Run after the held page is ready and before the first measure, such as an edit. */
  act?: (page: Page) => Promise<void>;
  /** Measure once more this long after the first, the RPC still held. */
  holdFor?: number;
}

const RPC = "/api/v1/plugins/scott-tasks/rpc/";
/** The task page's key in the top bar, before and after it gained its own marker. */
const KEY = `[data-task-key-crumb], header [aria-current="page"]`;
const TASKS = "/plugins/scott-tasks/tasks";
const COMMENT = `[role="textbox"][aria-label="Comment"]`;
const TOLERANCE_PX = 0.5;

/** The seeded tasks; the WEB project's id is looked up by its prefix. */
const SEED = {
  webProject: "",
  labelledTask: "WEB-3",
  bigTask: "BIG-111",
};

async function projectIdByPrefix(base: string, prefix: string): Promise<string> {
  const response = await fetch(`${base}${RPC}listProjects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const read = (await response.json()) as {
    result?: { projects?: { id: string; prefix: string }[] };
  };
  const project = read.result?.projects?.find((entry) => entry.prefix === prefix);
  if (!project) throw new Error(`no ${prefix} project on ${base}; seed it first`);
  return project.id;
}

const probes = (): Probe[] => [
  {
    name: "labels-detail-phone",
    about: "A task with four long labels; listLabels held: its chips draw with the task.",
    device: "phone",
    path: `${TASKS}/task/${SEED.labelledTask}`,
    hold: { method: "listLabels" },
    heldReady: `[aria-label="Task title"]`,
    settled: `[aria-label="Task title"]`,
    targets: {
      labels: `button[aria-label="Edit labels (L)"]`,
      title: `[aria-label="Task title"]`,
      comment: `[role="textbox"][aria-label="Comment"]`,
    },
  },
  {
    name: "labels-list-phone",
    about: "The project list with the long-labelled task; listLabels held.",
    device: "phone",
    path: `${TASKS}/${SEED.webProject}`,
    hold: { method: "listLabels" },
    heldReady: `[data-task-key="${SEED.labelledTask}"]`,
    settled: `[data-task-key="${SEED.labelledTask}"]`,
    targets: {
      row: `[data-task-key="${SEED.labelledTask}"]`,
      firstChip: `[data-task-key="${SEED.labelledTask}"] [data-slot="badge"] >> visible=true`,
      next: `[data-task-key="WEB-4"]`,
    },
  },
  {
    name: "labels-list-desktop",
    about: "The same list at desktop width.",
    device: "desktop",
    path: `${TASKS}/${SEED.webProject}`,
    hold: { method: "listLabels" },
    heldReady: `[data-task-key="${SEED.labelledTask}"]`,
    settled: `[data-task-key="${SEED.labelledTask}"]`,
    targets: {
      row: `[data-task-key="${SEED.labelledTask}"]`,
      firstChip: `[data-task-key="${SEED.labelledTask}"] [data-slot="badge"] >> visible=true`,
    },
  },
  {
    name: "presets-desktop",
    about: "Three presets, none remembered; listPresets held until the sidebar settles.",
    device: "desktop",
    path: `${TASKS}/all`,
    hold: { method: "listPresets" },
    heldReady: `text=Agent presets`,
    settled: `[data-sidebar-row-pending]`,
    settledGone: true,
    targets: {
      newPreset: `[data-bb-plugin="scott-tasks"] >> text=New preset`,
      manage: `[data-bb-plugin="scott-tasks"] >> text=Manage`,
    },
  },
  {
    name: "presets-failed-desktop",
    about: "Three presets, none remembered; listPresets held, then failed: New preset stays put.",
    device: "desktop",
    path: `${TASKS}/all`,
    hold: { method: "listPresets", fail: true },
    heldReady: `text=Agent presets`,
    settled: `[data-sidebar-row-pending]`,
    settledGone: true,
    targets: {
      newPreset: `[data-bb-plugin="scott-tasks"] >> text=New preset`,
      manage: `[data-bb-plugin="scott-tasks"] >> text=Manage`,
    },
  },
  ...(["desktop", "phone"] as const).flatMap((device): Probe[] => [
    {
      name: `composer-comments-${device}`,
      about: "A task with activity; listComments held: the composer is the page's pinned last row.",
      device,
      path: `${TASKS}/task/${SEED.labelledTask}`,
      hold: { method: "listComments" },
      heldReady: COMMENT,
      settled: `[data-activity-line]`,
      targets: { comment: COMMENT, send: `[data-comment-composer] button[aria-label="Comment"]` },
    },
    {
      name: `composer-comments-failed-${device}`,
      about: "The same, the activity read failed.",
      device,
      path: `${TASKS}/task/${SEED.labelledTask}`,
      hold: { method: "listComments", fail: true },
      heldReady: COMMENT,
      settled: `section[aria-label="Activity"] .text-destructive`,
      targets: { comment: COMMENT },
    },
    {
      name: `composer-files-${device}`,
      about:
        "A task with an image attachment; listAttachments held: the files land below sub-tasks.",
      device,
      path: `${TASKS}/task/${SEED.labelledTask}`,
      hold: { method: "listAttachments" },
      heldReady: COMMENT,
      settled: `button[aria-label^="Remove"]`,
      targets: {
        comment: COMMENT,
        subTask: `button:has-text("Add sub-task")`,
        activity: `section[aria-label="Activity"] h2`,
      },
    },
  ]),
  {
    name: "project-chip-phone",
    about:
      "A task with no labels; listProjects held: the project chip's name lands in the rail's wrapping row.",
    device: "phone",
    path: `${TASKS}/task/WEB-5`,
    hold: { method: "listProjects" },
    heldReady: `[aria-label="Task title"]`,
    settled: `aside button:has-text("Webapp")`,
    targets: {
      labels: `button[aria-label="Edit labels (L)"]`,
      target: `aside button:has-text("Dispatch target:")`,
      description: `[aria-label="Description"]`,
    },
    textTargets: ["target"],
  },
  {
    name: "dispatch-target-desktop",
    about:
      "A task of a linked project; listBbProjects held: the target's own row names it in place.",
    device: "desktop",
    path: `${TASKS}/task/${SEED.labelledTask}`,
    hold: { method: "listBbProjects" },
    heldReady: `button[aria-label="Dispatch target: …"], button:has-text("Dispatch target: …")`,
    settled: `button:has-text("Dispatch target: …")`,
    settledGone: true,
    targets: {
      target: `aside button:has-text("Dispatch target:")`,
      dispatch: `aside button:has-text("Dispatch to")`,
    },
  },
  {
    name: "project-title-desktop",
    about:
      "A project list opened directly; listProjects held: its title keeps the swatch's slot, the tabs their column.",
    device: "desktop",
    path: `${TASKS}/${SEED.webProject}`,
    hold: { method: "listProjects" },
    heldReady: `[data-project-swatch]`,
    settled: `[data-project-swatch][style]`,
    targets: {
      title: `[data-project-swatch] + span`,
      swatch: `[data-project-swatch]`,
      tabs: `nav[aria-label="Task views"] button >> nth=0`,
    },
    textTargets: ["title"],
  },
  {
    name: "key-desktop",
    about: "A task opened directly; listProjects held, then answered.",
    device: "desktop",
    path: `${TASKS}/task/${SEED.bigTask}`,
    hold: { method: "listProjects" },
    heldReady: `[data-crumb-pending]`,
    settled: `[data-crumb-pending]`,
    settledGone: true,
    targets: { key: KEY },
  },
  {
    name: "key-failed-desktop",
    about: "A task opened directly; listProjects held, then failed.",
    device: "desktop",
    path: `${TASKS}/task/${SEED.bigTask}`,
    hold: { method: "listProjects", fail: true },
    heldReady: `[data-crumb-pending]`,
    settled: `[data-crumb-pending]`,
    settledGone: true,
    targets: { key: KEY },
  },
  {
    name: "pager-desktop",
    about: "A task of a 113-task project opened directly; the sibling read held.",
    device: "desktop",
    path: `${TASKS}/task/${SEED.bigTask}`,
    hold: { method: "listTasks", when: (body) => body.includes(`"parentTaskId":null`) },
    heldReady: `[data-pager-count]`,
    settled: `[data-pager-count]:text-matches("\\\\d+ / 113")`,
    targets: {
      count: `[data-pager-count]`,
      previous: `button[aria-label="Previous task"]`,
    },
  },
  {
    name: "activity-desktop",
    about:
      "A status pick with the activity re-read held past 10s: its line shows at once, the composer never moves.",
    device: "desktop",
    path: `${TASKS}/task/WEB-5`,
    hold: { method: "listComments", when: () => holdComments },
    heldReady: COMMENT,
    // The server's row has replaced the edit's pending line.
    settled: `[data-pending-activity]`,
    settledGone: true,
    targets: { comment: COMMENT },
    holdFor: 12_000,
    async act(page) {
      holdComments = true;
      await page
        .getByRole("button", { name: /^Status:/ })
        .first()
        .click();
      // The current status is named "… (current)", so an exact name is always another one.
      const todo = page.getByRole("menuitem", { name: "Todo", exact: true });
      const next = (await todo.count()) > 0 ? "Todo" : "In Review";
      await page.getByRole("menuitem", { name: next, exact: true }).click();
      // The edit must have happened, or the probe proves nothing.
      await page
        .getByRole("button", { name: `Status: ${next}` })
        .first()
        .waitFor();
      await page.waitForTimeout(1500);
    },
  },
];

let holdComments = false;

/** A phone as the touch layouts see it (coarse pointer, 390×844), or a desktop window. */
function deviceOptions(device: Device) {
  const phone = device === "phone";
  return {
    viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    deviceScaleFactor: phone ? 3 : 1,
    isMobile: phone,
    hasTouch: phone,
    colorScheme: "dark" as const,
  };
}

async function measure(page: Page, targets: Record<string, string>) {
  const boxes: Record<string, Box | null> = {};
  for (const [name, selector] of Object.entries(targets)) {
    boxes[name] = await page
      .locator(selector)
      .first()
      .boundingBox({ timeout: 2000 })
      .catch(() => null);
  }
  return boxes;
}

function moved(before: Box | null, after: Box | null, startOnly = false): string | null {
  // A control that is not there cannot pass: the probe would prove nothing.
  if (before === null || after === null) {
    return before === null && after === null ? "missing" : before === null ? "appeared" : "went";
  }
  const deltas = (startOnly ? (["x", "y"] as const) : (["x", "y", "width", "height"] as const))
    .map((key) => [key, after[key] - before[key]] as const)
    .filter(([, delta]) => Math.abs(delta) > TOLERANCE_PX);
  return deltas.length === 0
    ? null
    : deltas.map(([key, delta]) => `${key} ${delta > 0 ? "+" : ""}${delta.toFixed(2)}`).join(", ");
}

/** A cold page in its own context, so another tab cannot feed it remembered data. */
async function openCold(cdpUrl: string, device: Device) {
  const browser = await chromium.connectOverCDP(cdpUrl);
  const context = await browser.newContext(deviceOptions(device));
  const page = await context.newPage();
  await page.addInitScript(() => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("bb-tasks:")) localStorage.removeItem(key);
    }
    if (!localStorage.getItem("bb.theme")) localStorage.setItem("bb.theme", "dark");
  });
  return {
    page,
    async close() {
      await context.close();
      await browser.close().catch(() => {});
    },
  };
}

/**
 * Hold every call of an RPC until `release`: then each held call goes on (or fails, as every
 * later call does in fail mode), and `release` waits for every held call's response.
 */
async function holdRpc(page: Page, method: string, when?: (body: string) => boolean) {
  const held: Route[] = [];
  let state: "holding" | "passing" | "failing" = "holding";
  const fail = (route: Route) => route.fulfill({ status: 500, body: "probe: failed read" });
  await page.route(`**${RPC}${method}`, async (route) => {
    if (when && !when(route.request().postData() ?? "")) return route.continue();
    if (state === "holding") held.push(route);
    else if (state === "failing") await fail(route);
    else await route.continue();
  });
  return {
    held: () => held.length,
    async release(mode: "pass" | "fail") {
      state = mode === "fail" ? "failing" : "passing";
      const routes = held.splice(0);
      await Promise.all(
        routes.map(async (route) => {
          await (mode === "fail" ? fail(route) : route.continue());
          await route.request().response();
        }),
      );
      return routes.length;
    },
  };
}

async function run(probe: Probe, cdpUrl: string, base: string, out: string | undefined) {
  const { page, close } = await openCold(cdpUrl, probe.device);
  holdComments = false;
  try {
    const hold = await holdRpc(page, probe.hold.method, probe.hold.when);
    await page.goto(base + probe.path);
    await page.locator(probe.heldReady).first().waitFor({ state: "attached", timeout: 30_000 });
    if (probe.act) await probe.act(page);
    await page.waitForTimeout(1500);
    if (hold.held() === 0) throw new Error(`no ${probe.hold.method} call was held`);
    const before = await measure(page, probe.targets);
    if (out) await page.screenshot({ path: join(out, `${probe.name}-held.png`) });
    let late: Record<string, Box | null> | undefined;
    if (probe.holdFor) {
      await page.waitForTimeout(probe.holdFor);
      late = await measure(page, probe.targets);
    }

    const released = await hold.release(probe.hold.fail ? "fail" : "pass");
    // The held responses have arrived; then the page must show it has applied them.
    await page
      .locator(probe.settled)
      .first()
      .waitFor({ state: probe.settledGone ? "detached" : "visible", timeout: 30_000 });
    await page.waitForTimeout(1500);
    const after = await measure(page, probe.targets);
    if (out) await page.screenshot({ path: join(out, `${probe.name}-settled.png`) });

    const failures = Object.keys(probe.targets).flatMap((name) => {
      const startOnly = probe.textTargets?.includes(name) ?? false;
      const changes = [
        late ? moved(before[name] ?? null, late[name] ?? null, startOnly) : null,
        moved(before[name] ?? null, after[name] ?? null, startOnly),
      ];
      return changes.flatMap((change, index) =>
        change ? [`${name}${index === 0 ? " (still held)" : ""}: ${change}`] : [],
      );
    });
    return { name: probe.name, ok: failures.length === 0, failures, released, before, late, after };
  } finally {
    await close();
  }
}

/** Every visible Tasks control on screen, keyed by its name and its place among namesakes. */
async function controls(page: Page): Promise<Record<string, Box>> {
  return page.evaluate(() => {
    const selector = `button, a[href], input, textarea, [role="textbox"], [role="tab"], [data-task-key]`;
    const boxes: Record<string, { x: number; y: number; width: number; height: number }> = {};
    const seen = new Map<string, number>();
    // Plugin roots nest (a portal inside a slot), so each element is counted once.
    const elements = new Set<HTMLElement>();
    for (const root of document.querySelectorAll(`[data-bb-plugin="scott-tasks"]`)) {
      for (const element of root.querySelectorAll<HTMLElement>(selector)) elements.add(element);
    }
    {
      for (const element of elements) {
        if (!element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
        const rect = element.getBoundingClientRect();
        if (rect.width === 0 || rect.bottom <= 0 || rect.top >= innerHeight) continue;
        if (rect.right <= 0 || rect.left >= innerWidth) continue;
        const name =
          element.getAttribute("aria-label") ??
          element.dataset.taskKey ??
          (element.textContent ?? "").trim().slice(0, 40);
        // The nearest labelled region tells apart two controls of the same name, such as the
        // project chip in the top bar and in the rail.
        const region =
          element.parentElement
            ?.closest("[aria-label], header, nav, aside, main")
            ?.getAttribute("aria-label") ??
          element.parentElement?.closest("header, nav, aside, main")?.tagName.toLowerCase() ??
          "";
        const base = `${region}>${element.tagName.toLowerCase()}:${name}`;
        const index = seen.get(base) ?? 0;
        seen.set(base, index + 1);
        boxes[`${base}#${index}`] = {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
        };
      }
    }
    return boxes;
  });
}

interface SweepPage {
  name: string;
  device: Device;
  path: string;
}

const sweepPages = (): SweepPage[] =>
  (["desktop", "phone"] as const).flatMap((device) => [
    { name: `task-${device}`, device, path: `${TASKS}/task/${SEED.labelledTask}` },
    { name: `all-${device}`, device, path: `${TASKS}/all` },
    { name: `project-${device}`, device, path: `${TASKS}/${SEED.webProject}` },
  ]);

/** The plugin RPCs a cold page calls while it loads. */
async function readsOf(cdpUrl: string, base: string, target: SweepPage): Promise<string[]> {
  const { page, close } = await openCold(cdpUrl, target.device);
  const methods = new Set<string>();
  page.on("request", (request) => {
    const at = request.url().indexOf(RPC);
    if (at >= 0) methods.add(decodeURIComponent(request.url().slice(at + RPC.length)));
  });
  try {
    await page.goto(base + target.path);
    await page.waitForTimeout(8000);
    return [...methods].sort();
  } finally {
    await close();
  }
}

/**
 * Hold one read a page makes, then answer or fail it, and compare every control on screen in
 * both states. Content arriving may add controls; none already drawn may move.
 */
async function sweep(
  cdpUrl: string,
  base: string,
  target: SweepPage,
  method: string,
  mode: "pass" | "fail",
) {
  const { page, close } = await openCold(cdpUrl, target.device);
  try {
    const hold = await holdRpc(page, method);
    await page.goto(base + target.path);
    await page.waitForTimeout(4000);
    if (hold.held() === 0)
      return { page: target.name, method, mode, ok: true, skipped: "not called" };
    const before = await controls(page);
    const shot = values.out ? `${values.out}/${target.name}-${method}-${mode}` : undefined;
    if (shot) await page.screenshot({ path: `${shot}-held.png` });
    await hold.release(mode);
    await page.waitForTimeout(2500);
    const after = await controls(page);
    if (shot) await page.screenshot({ path: `${shot}-after.png` });
    const failures = Object.keys(before).flatMap((key) => {
      if (!after[key]) return [];
      const change = moved(before[key]!, after[key]!);
      return change ? [`${key}: ${change}`] : [];
    });
    return { page: target.name, method, mode, ok: failures.length === 0, failures };
  } finally {
    await close();
  }
}

const { values } = parseArgs({
  options: {
    cdp: { type: "string" },
    base: { type: "string" },
    out: { type: "string" },
    only: { type: "string", multiple: true },
    sweep: { type: "boolean" },
    method: { type: "string", multiple: true },
  },
});
if (!values.cdp || !values.base) {
  console.error("usage: layout-probe.ts --cdp <ws-url> --base <url> [--out <dir>] [--only <name>]");
  process.exit(2);
}
if (values.out) mkdirSync(values.out, { recursive: true });
SEED.webProject = await projectIdByPrefix(values.base, "WEB");
if (values.sweep) {
  let moves = 0;
  for (const target of sweepPages()) {
    if (values.only && !values.only.includes(target.name)) continue;
    for (const method of await readsOf(values.cdp, values.base, target)) {
      if (values.method && !values.method.includes(method)) continue;
      for (const mode of ["pass", "fail"] as const) {
        const result = await sweep(values.cdp, values.base, target, method, mode).catch(
          (error: unknown) => ({
            page: target.name,
            method,
            mode,
            ok: false,
            failures: [String(error)],
          }),
        );
        if (!result.ok) moves += 1;
        console.log(JSON.stringify(result));
      }
    }
  }
  process.exit(moves === 0 ? 0 : 1);
}
const selected = probes().filter((probe) => !values.only || values.only.includes(probe.name));
let failed = 0;
for (const probe of selected) {
  const result = await run(probe, values.cdp, values.base, values.out).catch((error: unknown) => ({
    name: probe.name,
    ok: false,
    failures: [String(error)],
  }));
  if (!result.ok) failed += 1;
  console.log(JSON.stringify(result));
}
process.exit(failed === 0 ? 0 : 1);

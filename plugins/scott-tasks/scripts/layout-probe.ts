#!/usr/bin/env bun
/**
 * Rendered-geometry checks for Tasks' loading states (BBP-246). Each probe opens a page cold in a
 * real browser, holds one plugin RPC, measures elements, lets the RPC go (or fail), and measures
 * them again: an element that moved or resized fails the probe. Run it against a test instance
 * seeded with the shapes the probes name (the seed is below).
 *
 *   bun plugins/scott-tasks/scripts/layout-probe.ts --cdp <ws-url> --base <http://127.0.0.1:PORT>
 *     [--out <dir>] [--only <probe-name>]...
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
  /** Run after the held page is ready and before the first measure, such as an edit. */
  act?: (page: Page) => Promise<void>;
  /** Measure once more this long after the first, the RPC still held. */
  holdFor?: number;
}

const RPC = "/api/v1/plugins/scott-tasks/rpc/";
/** The task page's key in the top bar, before and after it gained its own marker. */
const KEY = `[data-task-key-crumb], header [aria-current="page"]`;
const TASKS = "/plugins/scott-tasks/tasks";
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
      "A status pick with the activity re-read held past 10s: the composer moves once, with the tap.",
    device: "desktop",
    path: `${TASKS}/task/WEB-5`,
    hold: { method: "listComments", when: () => holdComments },
    heldReady: `[role="textbox"][aria-label="Comment"]`,
    settled: `[role="textbox"][aria-label="Comment"]`,
    targets: { comment: `[role="textbox"][aria-label="Comment"]` },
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

function moved(before: Box | null, after: Box | null): string | null {
  if (before === null || after === null) return before === after ? null : "appeared or went";
  const deltas = (["x", "y", "width", "height"] as const)
    .map((key) => [key, after[key] - before[key]] as const)
    .filter(([, delta]) => Math.abs(delta) > TOLERANCE_PX);
  return deltas.length === 0
    ? null
    : deltas.map(([key, delta]) => `${key} ${delta > 0 ? "+" : ""}${delta.toFixed(2)}`).join(", ");
}

async function run(probe: Probe, cdpUrl: string, base: string, out: string | undefined) {
  const browser = await chromium.connectOverCDP(cdpUrl);
  // Its own context: another tab on the same instance would write last-known data meanwhile.
  const context = await browser.newContext(deviceOptions(probe.device));
  const page = await context.newPage();
  holdComments = false;
  try {
    // Cold: nothing remembered from an earlier visit, in bb's dark appearance.
    await page.addInitScript(() => {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith("bb-tasks:")) localStorage.removeItem(key);
      }
      if (!localStorage.getItem("bb.theme")) localStorage.setItem("bb.theme", "dark");
    });
    const held: Route[] = [];
    let releaseNow = false;
    await page.route(`**${RPC}${probe.hold.method}`, async (route) => {
      const body = route.request().postData() ?? "";
      if (releaseNow || (probe.hold.when && !probe.hold.when(body))) return route.continue();
      held.push(route);
    });
    await page.goto(base + probe.path);
    await page.locator(probe.heldReady).first().waitFor({ state: "attached", timeout: 30_000 });
    if (probe.act) await probe.act(page);
    await page.waitForTimeout(1500);
    if (held.length === 0 && !probe.act) throw new Error(`${probe.hold.method} was never called`);
    const before = await measure(page, probe.targets);
    if (out) await page.screenshot({ path: join(out, `${probe.name}-held.png`) });
    let late: Record<string, Box | null> | undefined;
    if (probe.holdFor) {
      await page.waitForTimeout(probe.holdFor);
      late = await measure(page, probe.targets);
    }

    releaseNow = true;
    for (const route of held.splice(0)) {
      if (probe.hold.fail) await route.fulfill({ status: 500, body: "probe: failed read" });
      else await route.continue();
    }
    await page
      .locator(probe.settled)
      .first()
      .waitFor({ state: probe.settledGone ? "detached" : "visible", timeout: 30_000 });
    await page.waitForTimeout(1500);
    const after = await measure(page, probe.targets);
    if (out) await page.screenshot({ path: join(out, `${probe.name}-settled.png`) });

    const failures = Object.keys(probe.targets).flatMap((name) => {
      const changes = [
        late ? moved(before[name] ?? null, late[name] ?? null) : null,
        moved(before[name] ?? null, after[name] ?? null),
      ];
      return changes.flatMap((change, index) =>
        change ? [`${name}${index === 0 ? " (still held)" : ""}: ${change}`] : [],
      );
    });
    return { name: probe.name, ok: failures.length === 0, failures, before, late, after };
  } finally {
    await context.close();
    await browser.close().catch(() => {});
  }
}

const { values } = parseArgs({
  options: {
    cdp: { type: "string" },
    base: { type: "string" },
    out: { type: "string" },
    only: { type: "string", multiple: true },
  },
});
if (!values.cdp || !values.base) {
  console.error("usage: layout-probe.ts --cdp <ws-url> --base <url> [--out <dir>] [--only <name>]");
  process.exit(2);
}
if (values.out) mkdirSync(values.out, { recursive: true });
SEED.webProject = await projectIdByPrefix(values.base, "WEB");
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

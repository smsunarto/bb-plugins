// Where the rows of the list start, measured in a browser: jsdom draws the real
// list, and Chromium lays that markup out under app.css and Tailwind (BBP-240, BBP-285).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, afterEach, beforeAll, beforeEach, describe, it } from "vite-plus/test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { chromium, type Browser, type Page } from "playwright-core";
import { compile } from "tailwindcss";
import {
  EMPTY_QUEUE,
  CAPTAIN_RUNNING_PLUGINS,
  installInboxDomShims,
  makeSettledThread,
  makeSidebarProjects,
  makeSidebarThread,
} from "./helpers.ts";

const { document } = installInboxDomShims();
const { act, cleanup, configure, fireEvent, waitFor } = await import("@testing-library/react");
const { installTestPluginRuntime, loadPluginApp, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { disposeCaptainAvailability } = await import("../hooks/use-captain.ts");
const app = await loadPluginApp(() => import("../app.tsx"));
const inbox = app.threadLists[0]!;

// Captain's contract takes only bb's ids.
const on = (id: string) => ({ id, name: id, experimental_icon: "machine:unknown" });
const thread = (id: string, more: Partial<PluginSidebarThread> = {}) =>
  makeSidebarThread(`thr_${id}`, {
    host: on("local"),
    ...more,
    parentThreadId: more.parentThreadId ? `thr_${more.parentThreadId}` : null,
  });
const captain = (id: string, more: Partial<PluginSidebarThread> = {}) =>
  thread(id, { projectId: "captains", originPluginId: "captain", host: on("other"), ...more });
const child = (id: string, parentThreadId: string, more: Partial<PluginSidebarThread> = {}) =>
  thread(id, { projectId: "one", parentThreadId, ...more });
const working = { indicator: "runtime" } as const;
const settledThread = (id: string, more: Partial<PluginSidebarThread> = {}) =>
  makeSettledThread(`thr_${id}`, { host: on("local"), ...more });

/** Each kind of root, alone and with a family, on this machine and on another. */
const THREADS = [
  captain("captain"),
  captain("captain-parent"),
  child("crew", "captain-parent"),
  child("crew-far", "captain-parent", { host: on("other") }),
  child("crew-of-crew", "crew"),
  child("crew-of-far-crew", "crew-far"),
  captain("captain-asks", { hasPendingInteraction: true }),
  captain("shelved"),
  captain("shelved-parent"),
  child("shelved-crew", "shelved-parent"),
  thread("next"),
  thread("next-far", { host: on("other") }),
  thread("next-parent", { projectId: "two" }),
  child("next-child", "next-parent"),
  child("next-child-far", "next-parent", { host: on("other") }),
  child("next-grandchild", "next-child"),
  child("next-far-grandchild", "next-child-far"),
  thread("next-far-parent", { projectId: "two", host: on("other") }),
  child("next-far-child", "next-far-parent"),
  thread("next-loose", { projectId: "captains" }),
  thread("next-loose-parent", { projectId: "captains", host: on("other") }),
  child("next-loose-child", "next-loose-parent"),
  captain("group-captain-parent"),
  child("group-crew", "group-captain-parent"),
  thread("group-parent", { projectId: "two" }),
  child("group-child", "group-parent"),
  thread("group-far-parent", { projectId: "two", host: on("other") }),
  child("group-far-child", "group-far-parent"),
  thread("group-alone"),
  thread("group-alone-far", { host: on("other") }),
  captain("group-captain"),
  thread("waiting", working),
  thread("waiting-parent", { projectId: "two", host: on("other"), ...working }),
  child("waiting-child", "waiting-parent"),
  thread("waiting-loose", { projectId: "captains", ...working }),
  thread("waiting-loose-parent", { projectId: "captains", host: on("other"), ...working }),
  child("waiting-loose-child", "waiting-loose-parent"),
  thread("blocked"),
  thread("blocked-parent", { projectId: "two" }),
  child("blocked-child", "blocked-parent"),
  thread("blocked-loose", { projectId: "captains" }),
  thread("blocked-loose-parent", { projectId: "captains", host: on("other") }),
  child("blocked-loose-child", "blocked-loose-parent"),
  thread("pinned", { isPinned: true }),
  thread("pinned-loose", { projectId: "captains", isPinned: true }),
  thread("pinned-loose-far", { projectId: "captains", isPinned: true, host: on("other") }),
  thread("pinned-loose-parent", { projectId: "captains", isPinned: true, host: on("other") }),
  child("pinned-loose-child", "pinned-loose-parent"),
  child("pinned-loose-grandchild", "pinned-loose-child"),
  child("pinned-loose-child-far", "pinned-loose-parent", { host: on("other") }),
  child("pinned-loose-far-grandchild", "pinned-loose-child-far"),
  thread("pinned-loose-local-parent", { projectId: "captains", isPinned: true }),
  child("pinned-loose-local-child", "pinned-loose-local-parent"),
  thread("pinned-parent", { projectId: "two", isPinned: true }),
  child("pinned-child", "pinned-parent"),
  ...["snoozed", "slopcop", "automation"].flatMap((shelf) => {
    const loose = {
      projectId: "captains",
      originPluginId: shelf === "slopcop" ? "slopcop" : null,
    };
    return [
      thread(shelf, { originPluginId: loose.originPluginId }),
      thread(`${shelf}-loose`, loose),
      thread(`${shelf}-loose-far`, { ...loose, host: on("other") }),
    ];
  }),
  settledThread("settled"),
  settledThread("settled-parent"),
  settledThread("settled-child", { parentThreadId: "thr_settled-parent" }),
  settledThread("settled-far", { host: on("other") }),
  settledThread("settled-far-parent", { host: on("other") }),
  settledThread("settled-far-child", { parentThreadId: "thr_settled-far-parent" }),
  // Nothing says whose work this is until bb finds its parent.
  makeSettledThread("thr_undecided", { parentThreadId: "thr_gone" }),
];
/** The shelves whose loose rows start beside the folders, with a loose row on another machine. */
const PARKED = ["pinned", "snoozed", "slopcop", "automation"];
/** The user's own group, whose rows sit under its header in both modes. */
const GROUP = {
  id: "group",
  name: "Group",
  icon: "Layers",
  threadIds: [
    "thr_group-captain-parent",
    "thr_group-parent",
    "thr_group-far-parent",
    "thr_group-alone",
    "thr_group-alone-far",
    "thr_group-captain",
  ],
  createdAt: 1,
  updatedAt: 1,
};
const PARENTS = THREADS.flatMap(({ parentThreadId }) => parentThreadId ?? []);
const onShelf = (shelf: string) =>
  THREADS.flatMap(({ id }) => (id.startsWith(`thr_${shelf}`) ? [id] : []));
const CAPTAINS = THREADS.flatMap(({ id, originPluginId }) =>
  originPluginId === "captain" ? [id] : [],
);
const SHELVED = onShelf("shelved");

interface Options {
  grouped: boolean;
  phone: boolean;
  threads?: PluginSidebarThread[];
  /** The user's own groups. */
  groups?: (typeof GROUP)[];
  status?: "loading" | "ready";
  /** Whether the answers that say which machine is the main one come, fail or hang. */
  machine?: "known" | "fails" | "held";
  /** Holds the answer that says which threads are snoozed, and with it the list. */
  gateHeld?: boolean;
  /** Whether bb runs Captain. */
  captain?: boolean;
  /** A touch screen, also at desktop width. */
  touch?: boolean;
  /** False holds the answers that say which Captains are shelved. */
  captainsPlaced?: boolean;
  /** False holds the answer that says whose a settled child is. */
  settledKnown?: boolean;
  /** Sweep elementFromPoint around each chevron to measure its clipped touch hit area. */
  measureTarget?: boolean;
}

const held = () => new Promise<never>(() => {});

function mount({
  grouped,
  phone,
  threads = THREADS,
  groups = [GROUP],
  status = "ready",
  machine = "known",
  captainsPlaced = true,
  settledKnown = true,
  gateHeld = false,
  captain = true,
}: Options) {
  return renderSlot(
    inbox,
    {
      activeThreadId: null,
      activeProjectId: null,
      isCompactViewport: phone,
      onNavigate() {},
      experimental_scrollElement: document.body,
    },
    {
      pluginId: "gtd-sidebar",
      settings: { groupThreadsByProject: grouped },
      realtimeConnectionState: "connected",
      sidebarThreads: {
        status,
        threads,
        projects: makeSidebarProjects([
          { id: "one", name: "One" },
          { id: "two", name: "Two" },
          { id: "captains", name: "Captains" },
        ]),
        sections: [],
        experimental_archived: {
          status: "ready",
          hasNextPage: false,
          isFetchingNextPage: false,
          isFetchNextPageError: false,
          fetchNextPage: async () => {},
        },
      },
      rpc: {
        listLifecycle: () =>
          gateHeld
            ? held()
            : {
                rows: onShelf("snoozed").map((threadId) => ({
                  threadId,
                  snoozedAt: Date.now(),
                  snoozedUntil: Date.now() + 3_600_000,
                })),
              },
        listExpandedThreads: () => ({ threadIds: PARENTS }),
        listAutomationThreads: () => ({ threadIds: onShelf("automation") }),
        listAutoSettle: () => ({ overrides: {} }),
        listBlocked: () => ({
          marks: onShelf("blocked").map((threadId) => ({
            threadId,
            reason: "Waits on a key.",
            markedAt: 1,
          })),
        }),
        listGroups: () => ({ groups }),
        captains: () => ({ ids: CAPTAINS }),
        hiddenCaptains: () => (captainsPlaced ? { ids: SHELVED } : held()),
        needsYou: () => Object.fromEntries(CAPTAINS.map((id) => [id, 0])),
      },
      sdk: {
        subscribe: () => () => {},
        threads: {
          queue: EMPTY_QUEUE,
          list: ({ threadIds }: { threadIds?: string[] }) =>
            threadIds === undefined || settledKnown ? Promise.resolve([]) : held(),
        },
        hosts: { list: async () => [] },
        plugins: { list: async () => ({ plugins: captain ? CAPTAIN_RUNNING_PLUGINS : [] }) },
        system: {
          config: () => {
            if (machine === "fails") throw new Error("The read failed.");
            return machine === "known" ? { primaryHostId: "local" } : held();
          },
        },
      },
    } as never,
  );
}

/** The list's markup with every shelf and Shelved open. */
async function drawn(options: Options): Promise<string> {
  const { container } = mount(options);
  const row = (id: string) => container.querySelector(`[data-gtd-row="thr_${id}"]`);
  if (options.status !== "loading" && !options.gateHeld) {
    await waitFor(() => assert.ok(row("next") !== null, "the list was not drawn"));
    if (options.captainsPlaced !== false) {
      await waitFor(() =>
        assert.ok(container.querySelector("[data-gtd-shelved-group]") !== null, "no Shelved"),
      );
    }
    // A shelf's own groups show once it is open.
    const folded = '[aria-expanded="false"]:is(.gtd-shelf-toggle, .gtd-project-group-toggle)';
    let toggle: HTMLElement | null;
    while ((toggle = container.querySelector<HTMLElement>(folded))) fireEvent.click(toggle);
    await waitFor(() => assert.ok(row("settled") !== null, "Settled did not open"));
  }
  await act(async () => {});
  return container.innerHTML;
}

const { resolve } = createRequire(import.meta.url);
const appCss = readFileSync(new URL("../app.css", import.meta.url), "utf8");
// One compiler for the file: it keeps each class it has built.
const tailwind = await compile(
  '@import "tailwindcss/theme"; @import "tailwindcss/preflight"; @import "tailwindcss/utilities";',
  {
    loadStylesheet: async (id, base) => {
      const path = resolve(`${id}.css`);
      return { path, base, content: readFileSync(path, "utf8") };
    },
  },
);
function styles(html: string): string {
  const classes = [...html.matchAll(/class="([^"]*)"/g)].flatMap(([, names]) =>
    names!.replaceAll("&amp;", "&").split(/\s+/),
  );
  return `${tailwind.build(classes)}\n${appCss}`;
}

/** Px from the list's own edge: a glyph's middle, a text's start. Null for what a row does not draw. */
interface Edges {
  chevron: number | null;
  /** From the chevron's right edge to what follows it: the globe, or the title. */
  gap: number | null;
  /** The guide line its children draw, on a pointer's list. */
  guide: number | null;
  /** From the button's edges to the chevron's, which the focus ring shows. */
  ring: { left: number; right: number } | null;
  /** Where a tap reaches the chevron's button, after all clipping. */
  target: { left: number; right: number; height: number } | null;
  globe: number | null;
  title: number | null;
}
interface Measured {
  rows: Record<string, Edges>;
  /** The loading rows' bars, by section; "" for the list's own first load. */
  loading: Record<string, number[]>;
  /** The bar of each row that waits on its own, by thread. */
  waiting: Record<string, number>;
  /** The middles of the icons on project folders and on the user's own groups. */
  folderIcons: number[];
  /** Where their names start. */
  folderNames: number[];
  shelvedDivider: number | null;
}

let browser: Browser;
let desktopPage: Page;
let phonePage: Page;
let desktopTouchPage: Page;
beforeAll(async () => {
  browser = await chromium.launch();
  desktopPage = await (
    await browser.newContext({ viewport: { width: 1440, height: 6000 } })
  ).newPage();
  phonePage = await (
    await browser.newContext({
      viewport: { width: 390, height: 6000 },
      hasTouch: true,
      isMobile: true,
    })
  ).newPage();
  desktopTouchPage = await (
    await browser.newContext({
      viewport: { width: 1440, height: 6000 },
      hasTouch: true,
      isMobile: false,
    })
  ).newPage();
});
afterAll(() => browser?.close());

async function measure(options: Options): Promise<Measured> {
  const html = await drawn(options);
  const page = options.phone ? phonePage : options.touch ? desktopTouchPage : desktopPage;
  await page.setContent(
    `<meta name="viewport" content="width=device-width"><style>${styles(html)}</style>
     <div style="width:320px;height:6000px;display:flex">${html}</div>`,
  );
  return await page.evaluate((measureTarget) => {
    const edge = document.querySelector("[data-gtd-thread-content]")!.getBoundingClientRect().left;
    const left = (element: Element | null | undefined) =>
      element ? element.getBoundingClientRect().left - edge : null;
    const middle = (element: Element | null | undefined) =>
      element ? left(element)! + element.getBoundingClientRect().width / 2 : null;
    const rows: Record<string, Edges> = {};
    for (const row of document.querySelectorAll("[data-gtd-row]")) {
      const button = row.querySelector("button.gtd-disclosure");
      const glyph = button?.querySelector("svg");
      const chevron = glyph?.getBoundingClientRect();
      const box = button?.getBoundingClientRect();
      const hits = (x: number, y: number) =>
        document.elementFromPoint(x, y)?.closest("button") === button;
      const reach = (from: number, count: number, hit: (at: number) => boolean) =>
        Array.from({ length: count }, (_, step) => Math.round(from) + step).filter(hit);
      const tapped =
        measureTarget && box
          ? {
              x: reach(edge - 20, 160, (x) => hits(x, box.top + box.height / 2)),
              y: reach(box.top - 10, box.height + 20, (y) => hits(box.left + box.width / 2, y)),
            }
          : null;
      const globe = row.querySelector(".gtd-host-lead svg");
      const title = left(row.querySelector(".gtd-fading-text"));
      const guide = left(
        document
          .getElementById(button?.getAttribute("aria-controls") ?? "")
          ?.querySelector(".gtd-tree-line:last-child"),
      );
      rows[row.getAttribute("data-gtd-row")!.replace("thr_", "")] = {
        chevron: middle(glyph),
        gap: chevron ? (left(globe) ?? title)! - (chevron.right - edge) : null,
        guide,
        ring:
          box && chevron
            ? { left: chevron.left - box.left, right: box.right - chevron.right }
            : null,
        target: tapped
          ? {
              left: tapped.x[0]! - edge,
              right: tapped.x.at(-1)! + 1 - edge,
              height: tapped.y.length,
            }
          : null,
        globe: middle(globe),
        title,
      };
    }
    const loading: Record<string, number[]> = {};
    const waiting: Record<string, number> = {};
    for (const bar of document.querySelectorAll(".gtd-shimmer-row > *")) {
      const section = bar.closest("section")?.getAttribute("aria-label") ?? "";
      (loading[section] ??= []).push(left(bar)!);
      const row = bar.closest("[data-gtd-row]")?.getAttribute("data-gtd-row");
      if (row) waiting[row.replace("thr_", "")] = left(bar)!;
    }
    return {
      rows,
      loading,
      waiting,
      folderIcons: [...document.querySelectorAll("span.gtd-project-group-icon svg")].map((icon) =>
        middle(icon)!,
      ),
      folderNames: [...document.querySelectorAll(".gtd-project-group-name")].map((name) =>
        left(name)!,
      ),
      shelvedDivider: left(
        document.querySelector("[data-gtd-shelved-group] .gtd-project-group-toggle > span"),
      ),
    };
  }, Boolean(options.measureTarget));
}

beforeEach(() => {
  localStorage.clear();
  configure({ reactStrictMode: false });
});
afterEach(() => {
  cleanup();
  disposeCaptainAvailability();
});

const STEP = 16;
/** `folder` and `icon` are the two columns glyphs center in; `names` and `title` the texts beside them. */
const DESKTOP = { phone: false, folder: 16, names: 32 };
const PHONE = { phone: true, folder: 20, names: 40 };
const LAYOUTS = [
  { ...DESKTOP, name: "desktop, grouped", grouped: true, icon: 36, title: 48 },
  { ...DESKTOP, name: "desktop, flat", grouped: false, icon: 30, title: 42 },
  { ...PHONE, name: "phone, grouped", grouped: true, icon: 40, title: 56 },
  { ...PHONE, name: "phone, flat", grouped: false, icon: 34, title: 50 },
];

describe.each(LAYOUTS)("row columns: $name", ({ phone, grouped, folder, names, icon, title }) => {
  /** Where a loose row on a parked shelf starts: at the folders' names, if there are folders. */
  const loose = grouped ? names : title;
  let cachedDefault: Measured | null = null;
  async function defaultMeasured(): Promise<Measured> {
    if (!cachedDefault) {
      localStorage.clear();
      disposeCaptainAvailability();
      cachedDefault = await measure({ phone, grouped });
      cleanup();
      disposeCaptainAvailability();
      localStorage.clear();
    }
    return cachedDefault;
  }

  it("starts each root's title in its section's one column", async () => {
    const { rows, folderIcons, folderNames, shelvedDivider } = await defaultMeasured();
    const titles = (ids: string[]) => Object.fromEntries(ids.map((id) => [id, rows[id]!.title]));
    const all = (ids: string[], at: number) => Object.fromEntries(ids.map((id) => [id, at]));

    // One of the user's own groups, and each project's folder on each shelf that draws them.
    assert.equal(folderIcons.length > 3, grouped);
    assert.deepEqual([...new Set(folderIcons)], [folder]);
    assert.deepEqual([...new Set(folderNames)], [names]);

    const live = Object.keys(rows).filter((id) =>
      /^(next|waiting|blocked)(-far)?(-loose)?(-parent)?$/.test(id),
    );
    assert.equal(live.length, 14);
    // A Captain that waits for an answer is among them.
    live.push("captain-asks");
    assert.deepEqual(titles(live), all(live, title));
    // A Captain has no icon, so its name starts where a folder's does.
    const captains = ["captain", "captain-parent"];
    assert.deepEqual(titles(captains), all(captains, names));
    // Its divider on the Captains' names, and the Captains it holds in the threads' column.
    assert.equal(shelvedDivider, names);
    const shelved = ["shelved", "shelved-parent"];
    assert.deepEqual(titles(shelved), all(shelved, title));
    const settled = ["settled", "settled-parent", "settled-far"];
    assert.deepEqual(titles(settled), all(settled, loose));
    for (const shelf of PARKED) {
      assert.equal(rows[shelf]!.title, title, shelf);
      assert.equal(rows[`${shelf}-loose`]!.title, loose, `${shelf}-loose`);
    }
    // A machine beside the folders stands under their icons, where an arrow would.
    for (const id of ["settled-far", ...PARKED.map((shelf) => `${shelf}-loose-far`)]) {
      const { globe, title } = rows[id]!;
      assert.deepEqual({ globe, title }, { globe: grouped ? folder : icon, title: loose }, id);
    }
    // Room for a chevron beside a machine.
    for (const id of ["pinned-loose-parent", "settled-far-parent"]) {
      assert.equal(rows[id]!.title, grouped ? names + 10 : loose, id);
    }
    // A Captain in the user's own group starts where the group's threads do.
    assert.deepEqual(rows["group-captain-parent"], rows["group-parent"]);
    assert.deepEqual(rows["group-captain-parent"], rows["next-parent"]);
    // So does a row with a machine, or with nothing before its title.
    assert.deepEqual(rows["group-far-parent"], rows["next-far-parent"]);
    assert.deepEqual(rows["group-alone-far"], rows["next-far"]);
    assert.deepEqual(rows["group-alone"], rows["next"]);
    assert.deepEqual(rows["group-captain"], rows["next"]);
  }, 30_000);

  it("centers each root's chevron under the folders, or in the icon column behind them", async () => {
    const { rows } = await defaultMeasured();
    const chevrons = Object.fromEntries(
      Object.entries(rows)
        .filter(([id, row]) => row.chevron !== null && !/crew|child/.test(id))
        .map(([id, { chevron, globe }]) => [id, { chevron, globe }]),
    );
    const alone = (chevron: number) => ({ chevron, globe: null });
    assert.deepEqual(chevrons, {
      "captain-parent": alone(folder),
      "settled-parent": alone(grouped ? folder : icon),
      "pinned-loose-local-parent": alone(grouped ? folder : icon),
      // A globe takes the icon column, and the chevron stands before it.
      "next-far-parent": { chevron: folder, globe: icon },
      "next-loose-parent": { chevron: folder, globe: icon },
      "waiting-parent": { chevron: folder, globe: icon },
      "waiting-loose-parent": { chevron: folder, globe: icon },
      "blocked-loose-parent": { chevron: folder, globe: icon },
      "group-far-parent": { chevron: folder, globe: icon },
      "pinned-loose-parent": { chevron: folder, globe: grouped ? icon - 6 : icon },
      "settled-far-parent": { chevron: folder, globe: grouped ? icon - 6 : icon },
      // Titles that start further in leave the icon column free for it.
      "next-parent": alone(icon),
      "blocked-parent": alone(icon),
      "pinned-parent": alone(icon),
      "group-parent": alone(icon),
      "group-captain-parent": alone(icon),
      "shelved-parent": alone(icon),
    });
  }, 30_000);

  it("steps a family in under its parent, with one column for its globes, chevrons and line", async () => {
    const { rows } = await defaultMeasured();
    const parentOf = new Map(
      THREADS.flatMap(({ id, parentThreadId }) =>
        parentThreadId ? [[id.replace("thr_", ""), parentThreadId.replace("thr_", "")]] : [],
      ),
    );
    const lead = phone ? 16 : 12;
    let nested = 0;
    for (const [id, row] of Object.entries(rows)) {
      const parent = rows[parentOf.get(id) ?? ""];
      if (parent === undefined) continue;
      nested++;
      assert.equal(row.title, parent.title! + STEP, `${id}'s title`);
      const own = row.title - lead;
      const outer = parent.globe ?? (parentOf.has(parentOf.get(id)!) ? own - STEP : parent.chevron);
      if (row.globe !== null) assert.equal(row.globe, own, `${id}'s globe`);
      if (row.chevron !== null) {
        assert.equal(row.chevron, row.globe === null ? own : outer, `${id}'s chevron`);
      }
      if (!phone) assert.equal(parent.guide, outer, `the line down to ${id}`);
    }
    assert.equal(nested, PARENTS.filter((id) => id !== "thr_gone").length);
  }, 30_000);

  it("leaves no empty slot after any chevron, on every shelf and at every depth", async () => {
    const { rows } = await defaultMeasured();
    const parents = Object.entries(rows).filter(([, { chevron }]) => chevron !== null);
    assert.deepEqual(
      parents.map(([id]) => `thr_${id}`).sort(),
      [...new Set(PARENTS)].filter((id) => id !== "thr_gone").sort(),
    );
    for (const [id, row] of parents) {
      // Narrower than the 16px slot a globe takes.
      assert.ok(row.gap! >= 0 && row.gap! <= 14, `${id}: ${row.gap}px after the chevron`);
      if (row.globe === null) assert.ok(row.gap! <= 12, `${id}: ${row.gap}px to its title`);
      assert.deepEqual(row.ring, { left: 6, right: 6 }, `${id}'s chevron in its button`);
      // The button starts in the row, so nothing clips its ring.
      assert.ok(row.chevron! - (phone ? 14 : 12) >= 0, `${id}'s button`);
    }
  }, 30_000);

  it("draws loading rows where the loaded ones land", async () => {
    const { rows, loading } = await measure({
      phone,
      grouped,
      captainsPlaced: false,
      settledKnown: false,
    });
    assert.deepEqual([...new Set(loading["Captains"])], [names]);
    assert.deepEqual(loading["Settled"], [loose]);
    assert.equal(rows["settled"]!.title, loose);
  }, 30_000);

  const unpinned = THREADS.filter(({ isPinned }) => !isPinned);

  it("draws a new browser's first loading rows where the list then opens", async () => {
    const loading = async (options: Partial<Options>) => {
      cleanup();
      disposeCaptainAvailability();
      localStorage.clear();
      const measured = await measure({ phone, grouped, groups: [], threads: unpinned, ...options });
      return [...new Set(measured.loading[""])];
    };
    const { rows } = await measure({ phone, grouped, groups: [], threads: unpinned });
    assert.equal(rows["captain"]!.title, names);
    // No thread is in yet, so it goes by whether bb runs Captain.
    assert.deepEqual(await loading({ status: "loading" }), [names]);
    assert.deepEqual(await loading({ status: "loading", captain: false }), [title]);
    // The threads are in, and another read holds the list.
    assert.deepEqual(await loading({ gateHeld: true }), [names]);
    assert.deepEqual(await loading({ gateHeld: true, threads: THREADS }), [title]);
    assert.deepEqual(await loading({ gateHeld: true, groups: [GROUP] }), [title]);
  }, 30_000);

  it("draws the first rows where the list last opened, on Captains or on threads", async () => {
    const opened = async (threads: PluginSidebarThread[], groups: (typeof GROUP)[]) => {
      await drawn({ phone, grouped, threads, groups });
      cleanup();
      const { loading } = await measure({ phone, grouped, status: "loading" });
      cleanup();
      return [...new Set(loading[""])];
    };
    assert.deepEqual(await opened(unpinned, []), [names]);
    // Pinned threads, or the user's own group, stand before the Captains.
    assert.deepEqual(await opened(THREADS, []), [title]);
    assert.deepEqual(await opened(unpinned, []), [names]);
    assert.deepEqual(await opened(unpinned, [GROUP]), [title]);
  }, 30_000);

  it("gives a finger 44px on each chevron and leaves the title to the row", async () => {
    const { rows } = await measure({ phone, grouped, touch: true, measureTarget: true });
    for (const [id, { target, title: start, chevron, globe }] of Object.entries(rows)) {
      if (target === null) continue;
      assert.equal(target.right - target.left, 44, `${id}'s touch width`);
      assert.ok(target.height >= 44, `${id}'s touch height`);
      assert.ok(target.left >= 0, `${id} starts at ${target.left}`);
      // The list clips at the row's edge, and a desktop title beside the folders' column
      // starts 32px from it.
      const over = !phone && chevron === folder && globe === null ? 12 : 4;
      assert.ok(target.right - start! <= over, `${id}: ${target.right - start!}px of the title`);
    }
  }, 30_000);

  it("draws parents at once, without a globe, while the main machine is unknown", async () => {
    const loaded = await defaultMeasured();
    // Beside the folders, a loose family with children is `shelf` or `shared`.
    const waits = (id: string) => grouped && /^(pinned-loose|settled)-(?!far$)/.test(id);
    for (const machine of ["held", "fails"] as const) {
      cleanup();
      localStorage.clear();
      const { rows, waiting } = await measure({ phone, grouped, machine });
      // Its titles hang on the machine, so it waits, until the read has failed.
      assert.deepEqual(
        Object.keys(waiting).sort(),
        machine === "held" ? Object.keys(rows).filter(waits).sort() : [],
      );
      for (const [id, known] of Object.entries(loaded.rows)) {
        if (id in waiting) continue;
        const row = rows[id]!;
        // It keeps the folders' column until a globe needs the 10px.
        const moves = waits(id) && !/local|settled-(parent|child)/.test(id) ? 10 : 0;
        assert.equal(row.title, known.title! - moves, `${id}'s title, ${machine}`);
        assert.equal(row.globe, null, `${id}'s globe, ${machine}`);
        assert.equal(row.chevron === null, known.chevron === null, id);
        if (row.chevron === null) continue;
        const own = row.title === names ? folder : row.title - (phone ? 16 : 12);
        assert.equal(row.chevron, own, `${id}'s chevron, ${machine}`);
        if (!phone) assert.equal(row.guide, own, `${id}'s guide, ${machine}`);
      }
    }
  }, 30_000);
});

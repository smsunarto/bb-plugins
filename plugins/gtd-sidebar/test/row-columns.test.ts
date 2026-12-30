// Where the rows of the list start, measured in a browser: jsdom draws the real
// list, and Chromium lays that markup out under app.css and Tailwind (BBP-240, BBP-255).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, afterEach, beforeAll, beforeEach, describe, it } from "vite-plus/test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { chromium, type Browser } from "playwright-core";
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
  thread("waiting", working),
  thread("waiting-parent", { projectId: "two", host: on("other"), ...working }),
  child("waiting-child", "waiting-parent"),
  thread("waiting-loose", { projectId: "captains", ...working }),
  thread("waiting-loose-parent", { projectId: "captains", host: on("other"), ...working }),
  child("waiting-loose-child", "waiting-loose-parent"),
  thread("pinned", { isPinned: true }),
  thread("pinned-loose", { projectId: "captains", isPinned: true }),
  thread("pinned-loose-parent", { projectId: "captains", isPinned: true, host: on("other") }),
  child("pinned-loose-child", "pinned-loose-parent"),
  child("pinned-loose-grandchild", "pinned-loose-child"),
  child("pinned-loose-child-far", "pinned-loose-parent", { host: on("other") }),
  child("pinned-loose-far-grandchild", "pinned-loose-child-far"),
  thread("pinned-loose-local-parent", { projectId: "captains", isPinned: true }),
  child("pinned-loose-local-child", "pinned-loose-local-parent"),
  thread("pinned-parent", { projectId: "two", isPinned: true }),
  child("pinned-child", "pinned-parent"),
  ...["snoozed", "slopcop", "automation"].flatMap((shelf) => [
    thread(shelf, shelf === "slopcop" ? { originPluginId: "slopcop" } : {}),
    thread(`${shelf}-loose`, {
      projectId: "captains",
      ...(shelf === "slopcop" ? { originPluginId: "slopcop" } : {}),
    }),
  ]),
  makeSettledThread("thr_settled"),
  // Nothing says whose work this is until bb finds its parent.
  makeSettledThread("thr_undecided", { parentThreadId: "thr_gone" }),
];
/** The user's own group, whose rows sit under its header in both modes. */
const GROUP = {
  id: "group",
  name: "Group",
  icon: "Layers",
  threadIds: ["thr_group-captain-parent", "thr_group-parent"],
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
  status?: "loading" | "ready";
  /** Whether the answers that say which machine is the main one come, fail or hang. */
  machine?: "known" | "fails" | "held";
  /** A touch screen, also at desktop width. */
  touch?: boolean;
  /** False holds the answers that say which Captains are shelved. */
  captainsPlaced?: boolean;
  /** False holds the answer that says whose a settled child is. */
  settledKnown?: boolean;
}

const held = () => new Promise<never>(() => {});

function mount({
  grouped,
  phone,
  status = "ready",
  machine = "known",
  captainsPlaced = true,
  settledKnown = true,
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
        threads: THREADS,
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
        listLifecycle: () => ({
          rows: onShelf("snoozed").map((threadId) => ({
            threadId,
            snoozedAt: Date.now(),
            snoozedUntil: Date.now() + 3_600_000,
          })),
        }),
        listExpandedThreads: () => ({ threadIds: PARENTS }),
        listAutomationThreads: () => ({ threadIds: onShelf("automation") }),
        listAutoSettle: () => ({ overrides: {} }),
        listBlocked: () => ({ marks: [] }),
        listGroups: () => ({ groups: [GROUP] }),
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
        plugins: { list: async () => ({ plugins: CAPTAIN_RUNNING_PLUGINS }) },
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
  if (options.status !== "loading") {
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

/** Left edges in px from the list's own edge; null for what a row does not draw. */
interface Edges {
  chevron: number | null;
  /** From the chevron's right edge to what follows it: the globe, or the title. */
  gap: number | null;
  /** From the chevron's middle to the guide line its children draw, on a pointer's list. */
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
  folder: number | null;
  shelvedDivider: number | null;
}

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(() => browser?.close());

async function measure(options: Options): Promise<Measured> {
  const html = await drawn(options);
  const context = await browser.newContext({
    viewport: options.phone ? { width: 390, height: 4000 } : { width: 1440, height: 4000 },
    hasTouch: options.phone || options.touch === true,
    isMobile: options.phone,
  });
  try {
    const page = await context.newPage();
    await page.setContent(
      `<meta name="viewport" content="width=device-width"><style>${styles(html)}</style>
       <div style="width:320px;height:4000px;display:flex">${html}</div>`,
    );
    return await page.evaluate(() => {
      const edge = document
        .querySelector("[data-gtd-thread-content]")!
        .getBoundingClientRect().left;
      const left = (element: Element | null | undefined) =>
        element ? element.getBoundingClientRect().left - edge : null;
      const rows: Record<string, Edges> = {};
      for (const row of document.querySelectorAll("[data-gtd-row]")) {
        const button = row.querySelector("button.gtd-disclosure");
        const chevron = button?.querySelector("svg")?.getBoundingClientRect();
        const box = button?.getBoundingClientRect();
        const hits = (x: number, y: number) =>
          document.elementFromPoint(x, y)?.closest("button") === button;
        const reach = (from: number, count: number, hit: (at: number) => boolean) =>
          Array.from({ length: count }, (_, step) => Math.round(from) + step).filter(hit);
        const tapped = box && {
          x: reach(edge - 20, 160, (x) => hits(x, box.top + box.height / 2)),
          y: reach(box.top - 10, box.height + 20, (y) => hits(box.left + box.width / 2, y)),
        };
        const globe = left(row.querySelector(".gtd-host-lead svg"));
        const title = left(row.querySelector(".gtd-fading-text"));
        const guide = left(
          document
            .getElementById(button?.getAttribute("aria-controls") ?? "")
            ?.querySelector(".gtd-tree-line:last-child"),
        );
        rows[row.getAttribute("data-gtd-row")!.replace("thr_", "")] = {
          chevron: chevron ? chevron.left - edge : null,
          gap: chevron ? (globe ?? title)! - (chevron.right - edge) : null,
          guide:
            chevron && guide !== null ? guide - (chevron.left + chevron.width / 2 - edge) : null,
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
          globe,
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
        folder: left(document.querySelector(".gtd-project-group-name")),
        shelvedDivider: left(
          document.querySelector("[data-gtd-shelved-group] .gtd-project-group-toggle > span"),
        ),
      };
    });
  } finally {
    await context.close();
  }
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
const LAYOUTS = [
  {
    name: "desktop, grouped",
    phone: false,
    grouped: true,
    title: 48,
    chevron: 10,
    globe: 30,
    folders: 32,
  },
  {
    name: "desktop, flat",
    phone: false,
    grouped: false,
    title: 42,
    chevron: 10,
    globe: 24,
    folders: 42,
  },
  {
    name: "phone, grouped",
    phone: true,
    grouped: true,
    title: 56,
    chevron: 12,
    globe: 34,
    folders: 40,
  },
  {
    name: "phone, flat",
    phone: true,
    grouped: false,
    title: 50,
    chevron: 12,
    globe: 28,
    folders: 50,
  },
];

describe.each(LAYOUTS)(
  "row columns: $name",
  ({ phone, grouped, title, chevron, globe, folders }) => {
    it("lines Captains up with Next Action and Waiting, and shelves the hidden one step in", async () => {
      const { rows, folder, shelvedDivider } = await measure({ phone, grouped });
      const at = (id: string, edge: keyof Edges) => rows[id]![edge];

      const roots = ["captain", "captain-parent", "captain-asks"];
      roots.push(
        ...Object.keys(rows).filter((id) => /^(next|waiting)(-far)?(-loose)?(-parent)?$/.test(id)),
      );
      assert.equal(roots.length, 13);
      assert.deepEqual(
        Object.fromEntries(roots.map((id) => [id, at(id, "title")])),
        Object.fromEntries(roots.map((id) => [id, title])),
      );
      // A globe on each root of another machine, and on no other; a Captain never has one.
      const far = new Set([
        "next-far",
        "next-far-parent",
        "next-loose-parent",
        "waiting-parent",
        "waiting-loose-parent",
      ]);
      assert.deepEqual(
        Object.fromEntries(roots.map((id) => [id, at(id, "globe")])),
        Object.fromEntries(roots.map((id) => [id, far.has(id) ? globe : null])),
      );
      assert.equal(at("crew-far", "globe"), globe + STEP);
      // The chevron sits before the title, or before the globe where there is one.
      const beside = title - (phone ? 28 : 22);
      for (const id of roots) {
        const left = !id.endsWith("parent") ? null : far.has(id) ? chevron : beside;
        assert.equal(at(id, "chevron"), left, `${id}'s chevron`);
      }
      assert.deepEqual(rows["captain-parent"], rows["next-parent"]);

      // Crew steps in as any other thread's children do, at every level.
      for (const [crew, other] of [
        ["crew", "next-child"],
        ["crew-far", "next-child-far"],
        ["crew-of-crew", "next-grandchild"],
      ] as const) {
        assert.deepEqual(rows[crew], rows[other], crew);
      }
      assert.equal(at("crew", "title"), title + STEP);

      // A Captain in the user's own group starts where the group's threads do.
      assert.deepEqual(rows["group-captain-parent"], rows["captain-parent"]);
      assert.deepEqual(rows["group-captain-parent"], rows["group-parent"]);
      assert.deepEqual(rows["group-crew"], rows["group-child"]);

      // Shelved: its divider on the Captains' titles, its Captains a step in.
      assert.equal(shelvedDivider, title);
      assert.deepEqual(rows["shelved"], { ...rows["captain"], title: title + STEP });
      assert.equal(at("shelved-parent", "title"), title + STEP);
      assert.equal(at("shelved-parent", "chevron"), beside + STEP);
      assert.equal(at("shelved-crew", "title"), title + 2 * STEP);

      // The other shelves stay where they were.
      if (grouped) assert.equal(folder, folders);
      for (const shelf of ["pinned", "snoozed", "slopcop", "automation"]) {
        assert.equal(at(shelf, "title"), title, shelf);
        assert.equal(at(`${shelf}-loose`, "title"), folders, `${shelf}-loose`);
      }
      assert.equal(at("settled", "title"), folders);
      // Room for a chevron beside a machine.
      assert.equal(at("pinned-loose-parent", "title"), grouped ? folders + 10 : folders);
    }, 30_000);

    it("leaves no empty slot after any chevron, on every shelf and at every depth", async () => {
      const { rows } = await measure({ phone, grouped });
      const parents = Object.entries(rows).filter(([, { chevron }]) => chevron !== null);
      assert.deepEqual(
        parents.map(([id]) => `thr_${id}`).sort(),
        [...new Set(PARENTS)].filter((id) => id !== "thr_gone").sort(),
      );
      for (const [id, row] of parents) {
        // Narrower than the 16px slot a globe takes.
        assert.ok(row.gap! >= 0 && row.gap! <= 12, `${id}: ${row.gap}px after the chevron`);
        assert.deepEqual(row.ring, { left: 6, right: 6 }, `${id}'s chevron in its button`);
        // The button starts in the row, so nothing clips its ring.
        assert.ok(row.chevron! - 6 >= 0, `${id}'s button`);
        // Without a globe, the children's guide line starts under the chevron. A loose
        // family with a machine keeps the folders' guides, 10px left of its titles.
        if (phone || row.globe !== null) continue;
        assert.equal(row.guide, grouped && id === "pinned-loose-child" ? -10 : 0, `${id}'s guide`);
      }
    }, 30_000);

    it("draws loading rows where the loaded ones land", async () => {
      const first = await measure({ phone, grouped, status: "loading" });
      assert.deepEqual([...new Set(first.loading[""])], [title]);
      cleanup();
      localStorage.clear();
      const { rows, loading } = await measure({
        phone,
        grouped,
        captainsPlaced: false,
        settledKnown: false,
      });
      assert.deepEqual([...new Set(loading["Captains"])], [title]);
      assert.deepEqual(loading["Settled"], [folders]);
      assert.equal(rows["settled"]!.title, folders);
    }, 30_000);

    it("gives a finger 44px on each chevron and leaves the title to the row", async () => {
      const { rows } = await measure({ phone, grouped, touch: true });
      for (const [id, { target, title: start }] of Object.entries(rows)) {
        if (target === null) continue;
        // The list clips at the row's edge, and 44px from there would cover 12px of a
        // title in the folders' column. A globe moves the title out of the way.
        const beside = !phone && grouped && id === "pinned-loose-local-parent";
        assert.equal(target.right - target.left, beside ? 36 : 44, `${id}'s touch width`);
        assert.ok(target.height >= 44, `${id}'s touch height`);
        assert.ok(target.right - start! <= 4, `${id}: ${target.right - start!}px of the title`);
        assert.ok(target.left >= 0, `${id} starts at ${target.left}`);
      }
    }, 30_000);

    it("draws parents at once, without a globe, while the main machine is unknown", async () => {
      const loaded = await measure({ phone, grouped });
      const beside = phone ? 28 : 22;
      // Beside the folders, a loose family with children is `shelf` or `shared`.
      const loose = (id: string) => grouped && id.startsWith("pinned-loose-");
      for (const machine of ["held", "fails"] as const) {
        cleanup();
        localStorage.clear();
        const { rows, waiting } = await measure({ phone, grouped, machine });
        // Its titles hang on the machine, so it waits, until the read has failed.
        assert.deepEqual(
          Object.keys(waiting).sort(),
          machine === "held" ? Object.keys(rows).filter(loose).sort() : [],
        );
        for (const [id, known] of Object.entries(loaded.rows)) {
          if (id in waiting) continue;
          const row = rows[id]!;
          // It keeps the folders' column until a globe needs the 10px.
          const moves = loose(id) && !id.includes("local") ? 10 : 0;
          assert.equal(row.title, known.title! - moves, `${id}'s title, ${machine}`);
          assert.equal(row.globe, null, `${id}'s globe, ${machine}`);
          assert.equal(row.chevron === null, known.chevron === null, id);
          if (row.chevron === null) continue;
          assert.equal(row.chevron, row.title! - beside, `${id}'s chevron, ${machine}`);
          if (!phone) assert.equal(row.guide, 0, `${id}'s guide, ${machine}`);
        }
      }
    }, 30_000);
  },
);

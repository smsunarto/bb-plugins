// @vitest-environment jsdom
import type { ExperimentalPanelTab, ExperimentalPanelTabs } from "@get-bb/plugin-sdk/app";
import { loadPluginApp, mountPluginContentScripts } from "@get-bb/plugin-sdk/testing/app";
import { describe, expect, test, vi } from "vitest";
import {
  classifyOpen,
  newTabPressFor,
  observe,
  overviewPanel,
  SETTLE_MS,
  type Watch,
} from "./overview-default.ts";

const tab = (key: string, detail: ExperimentalPanelTab["detail"], closable = false) =>
  ({ key, title: key, status: null, closable, detail }) as ExperimentalPanelTab;
const info = tab("info", { kind: "info" });
const newTab = tab("new-1", { kind: "new-tab" }, true);
const readme = tab("file:README.md", { kind: "file", path: "README.md" } as never, true);
const plugin = (pluginId: string, id: string) =>
  tab(`${pluginId}:${id}`, {
    kind: "plugin",
    pluginId,
    tab: { id, context: { kind: "thread" }, availability: "fixed" },
    params: null,
  });

const overview = plugin("captain", "overview");
const changes = plugin("source-control", "changes");
const STRIP = [info, overview, changes, newTab, readme];
const [I, N, O, C, R] = [info.key, newTab.key, overview.key, changes.key, readme.key];
const panel = (open: boolean, selectedKey: string | null, tabs = STRIP): ExperimentalPanelTabs => ({
  open,
  selectedKey,
  tabs,
});

/** The panel as last seen: closed on `selectedKey`, which bb 0.50 keeps reporting while closed. */
const seen = (selectedKey: string | null, extra: Partial<Watch> = {}): Watch => ({
  ...observe("captain", null, "t1", panel(false, selectedKey), true, 0).watch,
  lastOpenKey: selectedKey,
  ...extra,
});

const S = { kind: "select", overviewKey: "captain:overview" };
const REF = { kind: "select", overviewKey: null };
const Z = { kind: "none" };

type Frame =
  | string
  | { tabs: ExperimentalPanelTabs; isCaptain?: boolean | null; at?: number; press?: symbol };

const wait = (k: string, open = true, p?: symbol): Frame => ({
  tabs: panel(open, k),
  isCaptain: null,
  press: p,
});
const at = (k: string, ms: number, p?: symbol): Frame => ({
  tabs: panel(true, k),
  at: ms,
  press: p,
});
const press = (k: string, p: symbol, open = true): Frame => ({ tabs: panel(open, k), press: p });

/** A run of observations on thread t1, one millisecond apart unless `at` says otherwise. */
function steps(start: Watch | null, frames: Frame[]) {
  let watch = start;
  let clock = 0;
  return frames.map((raw) => {
    const frame = typeof raw === "string" ? { tabs: panel(true, raw) } : raw;
    clock = frame.at ?? clock + 1;
    const step = observe(
      "captain",
      watch,
      "t1",
      frame.tabs,
      frame.isCaptain === undefined ? true : frame.isCaptain,
      clock,
      frame.press,
    );
    watch = step.watch;
    return step;
  });
}
const actions = (run: ReturnType<typeof steps>) => run.map((step) => step.action);

type RunCase = [string, string, Frame[], { kind: string; overviewKey?: string | null }[], boolean?];

const CLASSIFY_CASES: [string, Watch | null, ExperimentalPanelTabs, string][] = [
  ["onto Info -> generic", seen(C), panel(true, I), "generic"],
  ["onto New tab -> generic", seen(C), panel(true, N), "generic"],
  ["same tab -> restored", seen(C), panel(true, C), "restored"],
  ["lastOpenKey -> restored", seen(null, { lastOpenKey: C }), panel(true, C), "restored"],
  ["onto file -> explicit", seen(I), panel(true, R), "explicit"],
  ["onto plugin -> explicit", seen(O), panel(true, C), "explicit"],
  ["first observation -> none", null, panel(true, I), "none"],
  ["stays open -> none", seen(I, { open: true }), panel(true, I), "none"],
  ["stays closed -> none", seen(I), panel(false, I), "none"],
];

const P1 = Symbol();
const P2 = Symbol();

const TOGGLE_CASES: RunCase[] = [
  [
    "immediate + click keeps New tab during settle",
    I,
    [I, O, at(N, 250, P1), at(N, 350, P1), press(N, P1, false), press(N, P1)],
    [S, Z, Z, Z, Z, S],
  ],
  [
    "+ click on New tab survives Captain lookup",
    I,
    [wait(N), wait(N, true, P2), press(N, P2)],
    [Z, Z, Z],
  ],
  ["onto Info: selected at once", I, [I], [S]],
  ["reopening on last tab: selected on New tab", C, [C, N], [Z, S]],
  ["reopening on Overview: kept through New tab", O, [O, N], [Z, S]],
  ["bb's move after Overview is caught too", I, [I, O, N], [S, Z, S]],
  ["Overview missing from strip: opened by ref", I, [{ tabs: panel(true, I, [info]) }], [REF]],
  [
    "other plugin's overview is not Captain's",
    I,
    [{ tabs: panel(true, I, [info, plugin("someone-else", "overview")]) }],
    [REF],
  ],
];

const EXPLICIT_CASES: RunCase[] = [
  ["file link onto its file", I, [R], [Z]],
  ["same file link when last tab", R, [R, at(R, SETTLE_MS + 10)], [Z, Z], true],
  ["New tab after open settled", C, [C, at(N, SETTLE_MS + 10)], [Z, Z]],
  ["tab picked while panel open", I, [I, O, C, N], [S, Z, Z, Z]],
];

const BEFORE_CAPTAIN_DROPPED: [string, string, Frame[], boolean?][] = [
  ["user picks another tab meanwhile", C, [wait(I), wait(R), R]],
  ["user picks Info meanwhile (bb's own tab)", C, [wait(N), wait(I), I]],
  ["user goes back to initial Info tab", C, [wait(I), wait(N), wait(I), I]],
  ["panel closes meanwhile", C, [wait(I), wait(I, false), { tabs: panel(false, I) }]],
  ["thread is not a Captain's", C, [wait(I), { tabs: panel(true, I), isCaptain: false }], true],
  ["explicit open waits for nothing", I, [wait(R)], true],
];

const BEFORE_CAPTAIN_APPLIED: RunCase[] = [
  ["waits then selects Overview", C, [wait(C), wait(N), at(N, 5_000)], [Z, Z, S]],
  ["waiting toggle onto Info applies late", C, [wait(I), at(I, 60_000)], [Z, S]],
];

function runScenario(
  _: string,
  from: string,
  frames: Frame[],
  expected: object[],
  pendingNull?: boolean,
) {
  const run = steps(seen(from), frames);
  expect(actions(run)).toEqual(expected);
  if (pendingNull) expect(run.at(-1)?.watch.pending).toBeNull();
}

describe("classifyOpen", () => {
  test.each(CLASSIFY_CASES)("%s", (_, prev, next, expected) => {
    expect(classifyOpen(prev, next)).toBe(expected);
  });
});

const app = await loadPluginApp(() => import("./app.tsx"));

describe("the registered New Tab click listener", () => {
  test("uses a single delegated capture click listener with 0 MutationObserver scans, scopes to the matching panel, and disposes", async () => {
    const root = document.createElement("div");
    root.innerHTML = `
      <div data-split-pane-id="pane-a"><span id="anchor-a" hidden></span></div>
      <div data-split-pane-id="pane-b"><span id="anchor-b" hidden></span></div>
      <section id="thread-detail-secondary-panel-pane-a"></section>
      <section id="thread-detail-secondary-panel-pane-b"></section>
    `;
    document.body.append(root);
    const $ = (sel: string) => root.querySelector(sel)!;
    const observeSpy = vi.spyOn(MutationObserver.prototype, "observe");
    const docQueryAll = vi.spyOn(document, "querySelectorAll");
    const docAdd = vi.spyOn(document, "addEventListener");
    const docRemove = vi.spyOn(document, "removeEventListener");
    const scripts = await mountPluginContentScripts(app, { pluginId: "captain" });
    try {
      expect(observeSpy).not.toHaveBeenCalled();
      expect(docQueryAll).not.toHaveBeenCalled();
      const clickAdd = docAdd.mock.calls.find(([type]) => type === "click");
      expect(clickAdd).toBeDefined();
      expect(clickAdd?.[2]).toEqual({ capture: true, passive: true });

      const [anchorA, anchorB, panelA] = [
        $("#anchor-a"),
        $("#anchor-b"),
        $("#thread-detail-secondary-panel-pane-a"),
      ];
      expect(overviewPanel(anchorA)).toBe(panelA);
      expect(overviewPanel(anchorB)).toBe($("#thread-detail-secondary-panel-pane-b"));

      panelA.innerHTML = "<button data-panel-new-tab><span></span></button>";
      const button = panelA.querySelector("button")!;
      const icon = button.querySelector("span")!;
      const [opening] = steps(seen(I), [wait(I)]);
      const actionWith = (p: symbol | null) =>
        observe("captain", opening!.watch, "t1", panel(true, N), true, 80, p).action;

      // Untrusted synthetic click is ignored.
      button.click();
      expect(actionWith(newTabPressFor(anchorA))).toEqual(S);
      expect(newTabPressFor(anchorB)).toBeNull();

      // Trusted click on a nested element inside the + button is matched via target.closest(PLUS).
      (clickAdd?.[1] as ((event: Event) => void) | undefined)?.({
        isTrusted: true,
        target: icon,
      } as unknown as Event);
      const pressA = newTabPressFor(anchorA);
      expect(pressA).not.toBeNull();
      expect(newTabPressFor(anchorB)).toBeNull();
      expect(actionWith(pressA)).toEqual(Z);

      await scripts.lifecycle.dispose();
      expect(docRemove).toHaveBeenCalledWith("click", clickAdd?.[1], true);
      expect(document.querySelector("[data-captain-overview-style]")).toBeNull();
      expect(observeSpy).not.toHaveBeenCalled();
    } finally {
      await scripts.lifecycle.dispose();
      vi.restoreAllMocks();
      root.remove();
    }
  });
});

describe("a toggle on a Captain thread lands on Overview", () => {
  test.each(TOGGLE_CASES)("%s", runScenario);
});

describe("an explicit destination keeps its tab", () => {
  test.each(EXPLICIT_CASES)("%s", runScenario);
});

test("a thread bb has not named a Captain's never moves", () => {
  const run = steps(seen(I), [{ tabs: panel(true, I), isCaptain: false }]);
  expect(actions(run)).toEqual([Z]);
  expect(run[0]?.watch.pending).toBeNull();
});

describe("an open before bb says whether this is a Captain thread", () => {
  test.each(BEFORE_CAPTAIN_APPLIED)("%s", runScenario);
  test.each(BEFORE_CAPTAIN_DROPPED)("is dropped: %s", (_, from, frames, pendingNull) => {
    const run = steps(seen(from), frames);
    expect(actions(run)).toEqual(frames.map(() => Z));
    if (pendingNull) expect(run.at(-1)?.watch.pending).toBeNull();
  });
});

test("a switch to another thread starts over from a baseline", () => {
  const [first] = steps(seen(C), [wait(I)]);
  const other = observe("captain", first?.watch ?? null, "t2", panel(true, I), true, 2);
  expect(other.action).toEqual(Z);
  expect(other.watch).toMatchObject({ threadId: "t2", pending: null });
});

import { act, cleanup, createEvent, fireEvent, waitFor, within } from "@testing-library/react";
import { expect, vi } from "vitest";
import { loadPluginApp, renderSlot, type RenderSlotOptions } from "@get-bb/plugin-sdk/testing/app";
import {
  noteExpiresAt,
  type AskItem,
  type BlockedItem,
  type HealthItem,
  type NoteItem,
  type QueueItem,
} from "../src/contract/queue.ts";
import {
  captainContract,
  type CaptainTaskItem,
  type DriveFileItem,
  type RoutineRow,
} from "../src/contract/rpc.ts";
import {
  toShipPreview,
  type ShipChecks,
  type ShipReviewResult,
  type ShipSummary,
} from "../src/contract/ship.ts";
import { storedImage, withImageAddresses } from "../src/contract/item-images.ts";
import type { Step } from "../src/contract/steps.ts";
import { clearSessionNotes, stopFormPoll } from "../src/app/banner-actions.tsx";
import { phoneChose, phoneExpanded } from "../src/app/banner-list.tsx";
import { resetDraftCache } from "../src/app/other-drafts.ts";
import { shipStore } from "../src/app/ship-check.ts";

// jsdom lacks scrollIntoView and pointer capture (used by Radix Select); guard for Node-env contract tests.
if (typeof Element !== "undefined") {
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
  // jsdom times its events by a clock of its own, a browser by the page's: when each was made, or
  // here first asked, as React does on its way in.
  const made = new WeakMap<Event, number>();
  Object.defineProperty(Event.prototype, "timeStamp", {
    configurable: true,
    get(this: Event) {
      if (!made.has(this)) made.set(this, performance.now());
      return made.get(this);
    },
  });
}

export const CAPTAIN = "thr_captain";
export const SHIP_HEAD = "a".repeat(40);
const BASE_QUEUE = { snoozedUntil: null, skipOrder: null } as const;

export const EMPTY_TASKS = {
  tasks: [] as CaptainTaskItem[],
  total: 0,
  truncated: false,
  crewError: null as string | null,
  unavailable: [] as string[],
};
export const EMPTY_DRIVE = {
  total: 0,
  truncated: false,
  files: [] as DriveFileItem[],
  folder: null as string | null,
};

/** A task's page in Linear, which every task of a live Captain has. */
export const issueUrl = (key: string) => `https://linear.app/example/issue/${key}`;
/** Where a click on that page's link goes: the Linear app, on a desktop. */
export const issueAppUrl = (key: string) => `linear://linear.app/example/issue/${key}`;
export const issueTitle = (key: string) => `Open ${key} in Linear app (Ctrl-click for web)`;

export const makeAsk = (o: Partial<AskItem> = {}): AskItem => ({
  kind: "ask",
  key: `ask:${o.id ?? "a1"}`,
  id: o.id ?? "a1",
  askKind: "decision",
  text: "Pick the cache backend",
  detail: "Builds re-download deps. Redis is shared.",
  options: ["Redis", "SQLite"],
  task: "PLUG-8",
  taskUrl: issueUrl(o.task ?? "PLUG-8"),
  since: Date.now() - 40 * 60_000,
  answer: null,
  ...BASE_QUEUE,
  ...o,
});

export function makeNote(o: Partial<NoteItem> = {}): NoteItem {
  const id = o.id ?? "n1";
  const noteKind = o.noteKind ?? "answer";
  const since = o.since ?? Date.now() - 5 * 60_000;
  const seenAt = o.seenAt ?? null;
  return {
    kind: "note",
    key: `note:${id}`,
    id,
    noteKind,
    text: "Captain posted an update",
    detail: "",
    task: null,
    ...(o.task ? { taskUrl: issueUrl(o.task) } : {}),
    since,
    messageSeq: null,
    captainProjectId: "proj_cap",
    seenAt,
    expiresAt: noteExpiresAt(noteKind, since, seenAt),
    ...BASE_QUEUE,
    ...o,
  };
}

export const makeBlocked = (o: Partial<BlockedItem> = {}): BlockedItem => ({
  kind: "blocked",
  key: "blocked:int_1",
  threadId: "thr_crew",
  title: "approval: command execution",
  interactionKind: "approval",
  task: "PLUG-19",
  role: "Implement",
  since: Date.now(),
  ...BASE_QUEUE,
  ...o,
});

export const makeHealth = (o: Partial<HealthItem> = {}): HealthItem => ({
  kind: "health",
  key: `health:${CAPTAIN}:7000`,
  title: "Captain thread errored",
  detail: null,
  task: null,
  since: Date.now(),
  action: { kind: "retry-thread", threadId: CAPTAIN },
  ...BASE_QUEUE,
  ...o,
});

export const fileChange = (
  path: string,
  additions: number,
  deletions: number,
  status: "added" | "modified" | "deleted" | "renamed" = "modified",
) => ({ path, previousPath: null, status, additions, deletions, binary: false });

export function makeShipChecks(o: Partial<ShipChecks> = {}): ShipChecks {
  const status = o.status ?? "passed";
  const [passed, pending, failed] = [
    o.passed ?? (status === "passed" ? 3 : 0),
    o.pending ?? 0,
    o.failed ?? 0,
  ];
  return {
    status,
    passed,
    pending,
    failed,
    total: o.total ?? passed + pending + failed,
    items: o.items ?? (status === "passed" ? [{ name: "Test", state: "passed", url: null }] : []),
  };
}

export const SAMPLE_STEPS: Step[] = [
  {
    title: "Open your provider",
    action: { kind: "link", url: "https://example.com/key", label: "Open" },
  },
  { title: "Click Create key", action: { kind: "confirm", label: "Created" } },
];

type TaskCrew = NonNullable<CaptainTaskItem["crew"]>;
export const makeCrew = (
  state: TaskCrew["state"],
  role: string | null = "Implement",
  threadId = "thr_crew",
  extra?: Partial<TaskCrew>,
): TaskCrew => ({ threadId, role, state, ...extra });

export const makeTaskItem = (o: Partial<CaptainTaskItem> = {}): CaptainTaskItem => ({
  key: "GAME-5",
  title: "Verify Unity builds",
  status: "in_progress",
  ready: false,
  crew: makeCrew("idle", "Implement", "thr_crew1"),
  updatedAt: Date.now() - 3 * 86_400_000,
  taskUrl: issueUrl(o.key ?? "GAME-5"),
  ...o,
});

export function makeDriveFile(
  path: string,
  excerpt: string | null = `# ${path}\n\nBody`,
  o: Partial<DriveFileItem> = {},
): DriveFileItem {
  const parts = path.split("/");
  return {
    path,
    name: parts.at(-1)!,
    folder: parts.length > 1 ? parts.slice(0, -1).join("/") : null,
    modifiedAt: Date.now(),
    excerpt,
    ...o,
  };
}

export function makeShipSummary(o: Partial<ShipSummary> = {}): ShipSummary {
  const head = o.head ?? SHIP_HEAD;
  return {
    path: "pr",
    head,
    mergeBase: "b".repeat(40),
    targetBranch: "main",
    repo: "smsunarto/bb-plugins",
    crewBranch: "scott/bbp-282",
    pr: {
      number: 402,
      title: "fix(captain): clean up the ship ask banner",
      url: "https://github.com/smsunarto/bb-plugins/pull/402",
      state: "open",
      baseBranch: "main",
      headSha: head,
      headBranch: "scott/bbp-282",
      headOwner: "smsunarto",
    },
    verdict: "passed",
    reviewRounds: 2,
    note: null,
    commits: [
      { sha: "c".repeat(40), subject: "feat(captain): flatten the ship ask" },
      { sha: "d".repeat(40), subject: "test(captain): no nested surfaces" },
    ],
    commitsTruncated: false,
    files: [fileChange("plugins/captain/src/app/banner.tsx", 40, 12)],
    filesTruncated: false,
    totalAdditions: 40,
    totalDeletions: 12,
    checks: makeShipChecks(),
    checksCapturedAt: Date.now() - 10_000,
    checksStale: false,
    headMoved: null,
    unavailableReason: null,
    diffAvailable: true,
    ...o,
  };
}

export const makeShipAsk = (summary: ShipSummary | null, o: Partial<AskItem> = {}): AskItem =>
  makeAsk({
    askKind: "ship",
    text: `Ship ${o.task ?? "BBP-282"}: Ship ask banner layout`,
    detail: "",
    options: ["Ship", "Hold"],
    task: "BBP-282",
    since: Date.now() - 60_000,
    head: summary?.head ?? SHIP_HEAD,
    verdict: "passed",
    shipPath: summary?.path ?? "pr",
    ship: summary === null ? null : toShipPreview(summary),
    captainProjectId: "proj_home",
    ...o,
  });

export function makeRoutine(o: Partial<RoutineRow> = {}): RoutineRow {
  const now = Date.now();
  return {
    id: "r1",
    captainId: CAPTAIN,
    name: "Stalled crew sweep",
    instruction: "Nudge each crew thread stalled over two hours.",
    schedule: { cron: "0 9 * * 1-5", timezone: "Europe/Berlin" },
    automationId: "auto_1",
    createdAt: now,
    updatedAt: now,
    firedAt: null,
    deliveredAt: null,
    when: "Every weekday at 9:00 AM",
    automation: { enabled: true, nextRunAt: now + 3_600_000, lastRunAt: null },
    automationError: null,
    done: false,
    missed: false,
    lastRun: null,
    scheduleLoading: false,
    ...o,
  };
}

export async function loadCaptainSlots() {
  const app = await loadPluginApp(() => import("../src/app/app.tsx"));
  const byId = <T extends { id: string }>(xs: readonly T[], id: string) =>
    xs.find((e) => e.id === id)!;
  return {
    app,
    banner: byId(app.composerCustomizations, "needs-you").banners![0]!,
    overview: byId(app.tabs, "overview"),
    headerRow: byId(app.threadHeaderRows, "captain-crew"),
    adoptOverlay: byId(app.appOverlays, "adopt"),
    adoptAction: byId(app.threadActions, "adopt"),
    hideAction: byId(app.threadActions, "hide"),
    crewModels: byId(app.settingsSections, "crew-models"),
  };
}

type CaptainSlots = Awaited<ReturnType<typeof loadCaptainSlots>>;

export function cleanupBannerTest(): void {
  stopFormPoll();
  cleanup();
  window.sessionStorage.clear();
  window.localStorage.clear();
  clearSessionNotes();
  resetDraftCache();
  phoneExpanded.clear();
  phoneChose.clear();
  shipStore.clear();
}

// jsdom lays nothing out: what was measured last is in front. A real browser keeps its own.
if (typeof document !== "undefined" && !("elementFromPoint" in document)) {
  const last: Element[] = [];
  const measure = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function () {
    last[0] = this;
    return measure.call(this);
  };
  Object.assign(document, { elementFromPoint: () => last[0] ?? null });
  // Nor does anything there change its size.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

/** Stops the clock the click guards read, so a slow machine never runs it out; call to move it on. */
export const stopClock = () => {
  let now = performance.now();
  vi.spyOn(performance, "now").mockImplementation(() => now);
  return (ms: number) => void (now += ms);
};

type ListOf<T> = T[] | (() => T[]);
type RenderBannerOptions = {
  connection?: "connecting" | "connected" | "reconnecting";
  /** Skips the contract check of each reply, as the client does. */
  unchecked?: boolean;
  threadId?: string;
  captains?: string[];
  asks?: ListOf<QueueItem>;
  crew?: ListOf<QueueItem>;
  notes?: ListOf<QueueItem>;
  tasks?: ListOf<CaptainTaskItem>;
  rpc?: Record<string, (...args: never[]) => unknown>;
  sdk?: unknown;
  openUrl?: (url: string) => boolean;
  context?: { projectId?: string; threadId?: string };
  /** False when the thread has no side panel to open a tab in. */
  sidePanel?: boolean;
  panelTabs?: unknown;
  sidebarSplitLayout?: unknown;
  pluginId?: string;
};

const readList = <T>(src?: ListOf<T>): T[] => (typeof src === "function" ? src() : (src ?? []));

export const buildBannerRpc = (o: RenderBannerOptions) => ({
  captains: () => ({ ids: o.captains ?? [CAPTAIN] }),
  asks: () => ({ items: readList(o.asks) }),
  crew: () => ({ items: readList(o.crew) }),
  notes: () => ({ items: readList(o.notes) }),
  activeTasks: () => {
    const tasks = readList(o.tasks);
    return { ...EMPTY_TASKS, tasks, total: tasks.length };
  },
  resolveAsk: () => ({ state: "answered", warnings: [] }),
  defer: () => ({ snoozedUntil: null, skipOrder: null }),
  dismiss: () => ({ dismissedAt: Date.now() }),
  seeNote: () => ({ seen: 1 }),
  reopenBrowser: () => ({ state: "sent" }),
  shipReview: () => ({ summary: null, unavailableReason: "no test fixture" }),
  ...o.rpc,
});

type CaptainSlotOptions = Omit<RenderSlotOptions, "experimental_rpcContract" | "rpc"> & {
  rpc?: Record<string, (...args: never[]) => unknown>;
};

export const renderCaptainSlot = (
  slot: unknown,
  props: Record<string, unknown> = {},
  options: CaptainSlotOptions = {},
) =>
  renderSlot(
    slot as never,
    props as never,
    {
      experimental_rpcContract: captainContract,
      ...options,
    } as never,
  );

export function renderCaptainBanner(banner: CaptainSlots["banner"], o: RenderBannerOptions = {}) {
  const scope = {
    kind: "thread" as const,
    threadId: o.threadId ?? CAPTAIN,
    projectId: o.context?.projectId ?? "proj_home",
    environmentId: null,
  };
  const slot = renderCaptainSlot(
    banner,
    {},
    {
      composer: { scope },
      experimental_panel: { openTab: () => o.sidePanel ?? true },
      openUrl: o.openUrl ?? (() => true),
      rpc: buildBannerRpc(o) as never,
      ...(o.unchecked && { experimental_rpcContract: undefined }),
      ...(o.pluginId !== undefined && { pluginId: o.pluginId }),
      ...(o.context !== undefined && { context: o.context }),
      ...(o.connection !== undefined && { realtimeConnectionState: o.connection }),
      ...(o.sdk !== undefined && { sdk: o.sdk as never }),
      ...(o.panelTabs !== undefined && { experimental_panelTabs: o.panelTabs as never }),
      ...(o.sidebarSplitLayout !== undefined && {
        sidebarSplitLayout: o.sidebarSplitLayout as never,
      }),
    },
  );
  const calls = slot.inspection.rpcCalls;
  const of = (method: string) => calls.filter((c) => c.method === method);
  const inputsOf = (method: string) => of(method).map((c) => c.input);
  return { slot, calls, of, inputsOf };
}

type RenderShipBannerOptions = Omit<RenderBannerOptions, "asks"> & {
  summary?: ShipSummary | null;
  /** Cached preview on the ask item; defaults to `summary` (`null` for legacy asks without preview). */
  preview?: ShipSummary | null;
  ask?: Partial<AskItem>;
  pendingReview?: boolean;
  shipReview?: (i: {
    captainId: string;
    askId: string;
  }) => ShipReviewResult | Promise<ShipReviewResult>;
};

export function renderShipBanner(banner: CaptainSlots["banner"], o: RenderShipBannerOptions = {}) {
  const {
    summary = makeShipSummary(),
    preview = summary,
    ask,
    pendingReview,
    shipReview,
    rpc,
    context,
    ...rest
  } = o;
  const item = makeShipAsk(preview, {
    ...(summary !== null && { shipPath: summary.path }),
    ...ask,
  });
  const defaultReview = () =>
    pendingReview
      ? new Promise<never>(() => {})
      : {
          summary,
          unavailableReason: summary === null ? "ship snapshot unavailable" : null,
          liveHead: "matched" as const,
        };
  return renderCaptainBanner(banner, {
    asks: [item],
    context: context ?? { projectId: "proj_home", threadId: rest.threadId ?? CAPTAIN },
    ...rest,
    rpc: { shipReview: shipReview ?? defaultReview, ...rpc },
  });
}

type RenderOverviewOptions = {
  threadId?: string;
  pluginId?: string | null;
  tabVisible?: boolean;
  external?: boolean;
  connection?: "connecting" | "connected" | "reconnecting";
  panelTabs?: unknown;
  rpc: Record<string, (...args: never[]) => unknown>;
};

export const renderCaptainOverview = (
  overview: CaptainSlots["overview"],
  o: RenderOverviewOptions,
) =>
  renderCaptainSlot(
    overview,
    { threadId: o.threadId ?? CAPTAIN, environment: null },
    {
      ...(o.pluginId === null ? {} : { pluginId: o.pluginId ?? "captain" }),
      ...(o.tabVisible !== undefined && { tabVisible: o.tabVisible }),
      ...(o.connection !== undefined && { realtimeConnectionState: o.connection }),
      openFilePreview: () => true,
      openFileExternally: () => true,
      canOpenFileExternally: () => o.external ?? true,
      experimental_panel: { selectTab: () => true },
      experimental_panelTabs: (o.panelTabs ?? {
        open: true,
        selectedKey: "overview",
        tabs: [
          { key: "info", title: "Info", status: null, closable: false, detail: { kind: "info" } },
        ],
      }) as never,
      rpc: o.rpc,
    },
  );

export function mockMatchMedia(matches: boolean | ((query: string) => boolean)) {
  const orig = window.matchMedia;
  const listeners = new Set<() => void>();
  const add = (l: () => void) => void listeners.add(l);
  const del = (l: () => void) => void listeners.delete(l);
  window.matchMedia = ((media: string) => ({
    get matches() {
      return typeof matches === "function" ? matches(media) : matches;
    },
    media,
    onchange: null,
    addEventListener: (_: string, l: () => void) => add(l),
    removeEventListener: (_: string, l: () => void) => del(l),
    addListener: add,
    removeListener: del,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  const restore = () => void (window.matchMedia = orig);
  const fire = () => act(() => listeners.forEach((l) => l()));
  return Object.assign(restore, { fire, restore });
}

/** What a `ResizeObserver` tells of an element, which jsdom gives no size. */
export const entryOf = (target: Element) =>
  ({ target, contentRect: target.getBoundingClientRect() }) as unknown as ResizeObserverEntry;

export function mockResizeObserver(o?: {
  onObserve?: (target: Element, notify: ResizeObserverCallback, observer: ResizeObserver) => void;
}) {
  const subs = new Map<ResizeObserverCallback, Element[]>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly #cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        subs.set((this.#cb = cb), []);
      }
      observe(t: Element) {
        subs.get(this.#cb)?.push(t);
        o?.onObserve?.(t, this.#cb, this as never);
      }
      unobserve() {}
      disconnect() {
        subs.delete(this.#cb);
      }
    },
  );
  const fire = (entryFor: (t: Element) => Partial<ResizeObserverEntry>) =>
    subs.forEach((ts, cb) =>
      cb(
        ts.map((t) => Object.assign(entryOf(t), entryFor(t))),
        {} as ResizeObserver,
      ),
    );
  const notify = (
    entryFor: (t: Element) => Partial<ResizeObserverEntry> = (t) => ({ target: t }),
    wrapAct = true,
  ) => (wrapAct ? act(() => fire(entryFor)) : fire(entryFor));
  return { subs, notify };
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

type Queries = Pick<
  ReturnType<typeof within>,
  | "getByRole"
  | "findByRole"
  | "queryByRole"
  | "getByTestId"
  | "findByTestId"
  | "queryByTestId"
  | "getByLabelText"
>;
type Root = HTMLElement | Queries;
type Name = string | RegExp;
type RpcSlot = { inspection: { rpcCalls: { method: string; input: unknown }[] } };
type NavSlot = { inspection: { navigateCalls: unknown[] } };
const qOf = (r: Root): Queries => (r instanceof HTMLElement ? within(r) : r);
const checkText = (node: Node, parts: Name[], want: boolean) => {
  const text = node.textContent ?? "";
  for (const p of parts) {
    const a = want ? expect(text) : expect(text).not;
    if (typeof p === "string") a.toContain(p);
    else a.toMatch(p);
  }
};

const places = new WeakMap<Element, number>();
let lastPlace = 0;
/** jsdom puts every element at 0, 0: give each its own spot, far from the others. */
const placeOf = (el: Element): number => {
  if (!places.has(el)) places.set(el, (lastPlace += 1_000));
  return places.get(el)!;
};

export function missing(message: string): never {
  throw new Error(message);
}

export const ui = {
  undoNode: (root: ParentNode = document) => root.querySelector("[data-captain-undo]"),
  btn: (r: Root, name: Name) => qOf(r).getByRole("button", { name }) as HTMLButtonElement,
  findBtn: (r: Root, name: Name) =>
    qOf(r).findByRole("button", { name }) as Promise<HTMLButtonElement>,
  queryBtn: (r: Root, name: Name) =>
    qOf(r).queryByRole("button", { name }) as HTMLButtonElement | null,
  clickBtn: (r: Root, name: Name) => fireEvent.click(ui.btn(r, name)),
  clickFound: async (r: Root, name: Name) => void fireEvent.click(await ui.findBtn(r, name)),
  noBtns: (r: Root, ...names: Name[]) => names.forEach((n) => expect(ui.queryBtn(r, n)).toBeNull()),
  byId: (r: Root, id: string) => qOf(r).getByTestId(id) as HTMLElement,
  findId: (r: Root, id: string) => qOf(r).findByTestId(id) as Promise<HTMLElement>,
  queryId: (r: Root, id: string) => qOf(r).queryByTestId(id) as HTMLElement | null,
  link: (r: Root, name: Name) => qOf(r).getByRole("link", { name }) as HTMLElement,
  field: (r: Root, label: Name) =>
    qOf(r).getByLabelText(label) as HTMLInputElement | HTMLTextAreaElement,
  setField: (r: Root, label: Name, value: string) => ui.change(ui.field(r, label), value),
  /** The names of the buttons in `root`: a row of answers itself, or the answer rows inside it. */
  buttonNames: (root: HTMLElement) =>
    [
      ...(root.matches("[data-captain-answer-row], [data-captain-ship-answers]")
        ? root.querySelectorAll("button")
        : root.querySelectorAll("[data-captain-answer-row] button")),
    ].map((b) => b.getAttribute("aria-label") ?? b.textContent),
  attr: (el: Element | null | undefined, name: string) => el?.getAttribute(name),
  expanded: (el: Element) => el.getAttribute("aria-expanded"),
  checked: (el: Element) => el.getAttribute("aria-checked"),
  focused: (el: Element | null) => expect(document.activeElement).toBe(el),
  waitFocused: (el: Element) => waitFor(() => expect(document.activeElement).toBe(el)),
  settle: (ms = 30) => new Promise<void>((res) => setTimeout(res, ms)),
  tick: (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms)),
  pr: (n: number) => ({ number: n, url: `https://github.com/smsunarto/bb-plugins/pull/${n}` }),
  openTrigger: (el: HTMLElement) => (
    fireEvent.pointerDown(el, { button: 0, pointerType: "mouse" }),
    fireEvent.keyDown(el, { key: "Enter" })
  ),
  follows: (before: Node, after: Node) =>
    expect(before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy(),
  tokens: (el: Element, tokens: string) =>
    tokens.split(/\s+/u).forEach((t) => t && expect(el.classList.contains(t)).toBe(true)),
  inputsOf: (slot: RpcSlot, method: string) =>
    slot.inspection.rpcCalls.filter((c) => c.method === method).map((c) => c.input),
  expectRpc: (slot: RpcSlot, method: string, expected: unknown[]) =>
    waitFor(() => expect(ui.inputsOf(slot, method)).toEqual(expected)),
  rpcInputs: (inputsOf: (m: string) => unknown[], m: string, expected: unknown[]) =>
    waitFor(() => expect(inputsOf(m)).toEqual(expected)),
  hasText: (node: Node, ...parts: Name[]) => checkText(node, parts, true),
  noText: (node: Node, ...parts: Name[]) => checkText(node, parts, false),
  openUrls: (slot: NavSlot, ...urls: string[]) =>
    expect(slot.inspection.navigateCalls).toEqual(urls.map((url) => ({ method: "openUrl", url }))),
  toThread: (slot: NavSlot, threadId: string, options?: Record<string, unknown>) =>
    expect(slot.inspection.navigateCalls).toEqual([
      options === undefined
        ? expect.objectContaining({ method: "toThread", threadId })
        : { method: "toThread", threadId, options },
    ]),
  key: (el: Element, key: string, init?: KeyboardEventInit) =>
    fireEvent.keyDown(el, { key, ...init }),
  change: (el: Element, value: string) => fireEvent.change(el, { target: { value } }),
  /** An item's row in the banner's list, open or not. */
  row: (key: string) =>
    document.querySelector<HTMLElement>(`li[data-captain-item="${key}"]`) ??
    missing(`no row for ${key}`),
  /** The key of the row that is open, or null. */
  openKey: () =>
    document.querySelector("li[data-captain-item][data-open]")?.getAttribute("data-captain-item") ??
    null,
  /** Opens a closed row, or closes an open one. */
  toggleRow: (key: string) =>
    fireEvent.click(
      ui.row(key).querySelector("button[aria-expanded]") ?? missing(`${key} does not toggle`),
    ),
  /** An item's own Dismiss, on its row or beside its open title: the word, or an X that says it. */
  dismissBtn: (key: string): HTMLButtonElement => {
    const button = ui.row(key).querySelector<HTMLButtonElement>("[data-captain-dismiss]");
    expect(button?.textContent || button?.title).toBe("Dismiss");
    return button!;
  },
  /** Presses an item's Dismiss from the keyboard, which always counts. */
  dismiss: (key: string) => {
    const button = ui.dismissBtn(key);
    act(() => button.focus());
    fireEvent.click(button);
  },
  /**
   * A pointer's click, the `nth` in a row at one place. Each element has a place of its own unless
   * told `x`; `at` is the time of the press. Without a detail, `fireEvent.click` is a key's.
   */
  mouse: (
    button: HTMLElement,
    nth = 1,
    { x = placeOf(button), at = performance.now() }: { x?: number; at?: number } = {},
  ) => {
    const click = createEvent.click(button, { detail: nth, clientX: x });
    Object.defineProperty(click, "timeStamp", { value: at });
    return fireEvent(button, click);
  },
  /** Shows one of the banner's lists. Radix's tabs listen for the press, not the click. */
  pickTab: (r: Root, name: Name) =>
    fireEvent.mouseDown(qOf(r).getByRole("tab", { name }), { button: 0 }),
  /** The name and count of the list on show. */
  selectedTab: () => document.querySelector('[role="tab"][aria-selected="true"]')?.textContent,
  /** A phone's one control over how many rows show, or null where a list has no more than two. */
  fold: () => document.querySelector<HTMLButtonElement>("button[aria-controls][data-captain-fold]"),
  /** Shows every row of a phone's list, where there are more than it shows by itself. */
  showAll: () => void (ui.fold()?.ariaExpanded === "false" && fireEvent.click(ui.fold()!)),
  /** Every button and link an open item answers with, in order, by its text or else its name. */
  answerNames: (root: ParentNode = document) =>
    [...root.querySelectorAll("[data-captain-answers] :is(button, a)")].map(
      (el) => el.textContent || el.getAttribute("aria-label"),
    ),
  /** Opens an item's Remind me later menu by keyboard and picks one of its lines. */
  pickLater: (r: Root, line: RegExp) => {
    const trigger = ui.btn(r, /^Remind me later/u);
    act(() => trigger.focus());
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(within(document.body).getByRole("menuitem", { name: line }));
  },
};

/** One of Captain's stored images as an item's text brings it to the app. `id` is one hex digit. */
export const itemImage = (
  id: string,
  caption = "Shot " + id,
  width = 1600,
  height = 900,
  captainId = CAPTAIN,
) => withImageAddresses(storedImage({ id: id.repeat(64), caption, width, height }), captainId, []);
/** Every read Overview makes, answering with nothing. */
export const EMPTY_OVERVIEW_RPC = {
  captains: () => ({ ids: [CAPTAIN] }),
  asks: () => ({ items: [] as QueueItem[] }),
  notes: () => ({ items: [] }),
  crew: () => ({ items: [] }),
  tasks: () => EMPTY_TASKS,
  routines: () => ({ routines: [], serverTimezone: "UTC" }),
  drive: () => ({ ...EMPTY_DRIVE, folder: null }),
};
export const imageRpc = { itemImageResult: () => null };

import { act, cleanup } from "@testing-library/react";
import { vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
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
import { toShipPreview, type ShipChecks, type ShipSummary } from "../src/contract/ship.ts";
import type { Step } from "../src/contract/steps.ts";
import { clearSessionNotes, stopFormPoll } from "../src/app/banner-actions.tsx";
import { resetDraftCache } from "../src/app/other-drafts.ts";

export const CAPTAIN = "thr_captain";
export const SHIP_HEAD = "a".repeat(40);
const SHIP_MERGE_BASE = "b".repeat(40);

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

export function makeAsk(overrides: Partial<AskItem> = {}): AskItem {
  const id = overrides.id ?? "a1";
  return {
    kind: "ask",
    key: `ask:${id}`,
    id,
    askKind: "decision",
    text: "Pick the cache backend",
    detail: "Builds re-download deps. Redis is shared.",
    options: ["Redis", "SQLite"],
    task: "PLUG-8",
    since: Date.now() - 40 * 60_000,
    answer: null,
    snoozedUntil: null,
    skipOrder: null,
    ...overrides,
  };
}

export function makeNote(overrides: Partial<NoteItem> = {}): NoteItem {
  const id = overrides.id ?? "n1";
  const noteKind = overrides.noteKind ?? "answer";
  const since = overrides.since ?? Date.now() - 5 * 60_000;
  const seenAt = overrides.seenAt ?? null;
  return {
    kind: "note",
    key: `note:${id}`,
    id,
    noteKind,
    text: "Captain posted an update",
    detail: "",
    task: null,
    since,
    messageSeq: null,
    captainProjectId: "proj_cap",
    seenAt,
    expiresAt: noteExpiresAt(noteKind, since, seenAt),
    snoozedUntil: null,
    skipOrder: null,
    ...overrides,
  };
}

export function makeBlocked(overrides: Partial<BlockedItem> = {}): BlockedItem {
  return {
    kind: "blocked",
    key: "blocked:int_1",
    threadId: "thr_crew",
    title: "approval: command execution",
    interactionKind: "approval",
    task: "PLUG-19",
    role: "Implement",
    since: Date.now(),
    snoozedUntil: null,
    skipOrder: null,
    ...overrides,
  };
}

export function makeHealth(overrides: Partial<HealthItem> = {}): HealthItem {
  return {
    kind: "health",
    key: `health:${CAPTAIN}:7000`,
    title: "Captain thread errored",
    detail: null,
    task: null,
    since: Date.now(),
    action: { kind: "retry-thread", threadId: CAPTAIN },
    snoozedUntil: null,
    skipOrder: null,
    ...overrides,
  };
}

export const fileChange = (
  path: string,
  additions: number,
  deletions: number,
  status: "added" | "modified" | "deleted" | "renamed" = "modified",
) => ({ path, previousPath: null, status, additions, deletions, binary: false });

export function makeShipChecks(overrides: Partial<ShipChecks> = {}): ShipChecks {
  const status = overrides.status ?? "passed";
  const passed = overrides.passed ?? (status === "passed" ? 3 : 0);
  const pending = overrides.pending ?? 0;
  const failed = overrides.failed ?? 0;
  return {
    status,
    passed,
    pending,
    failed,
    total: overrides.total ?? passed + pending + failed,
    items:
      overrides.items ??
      (status === "passed" ? [{ name: "Test", state: "passed", url: null }] : []),
  };
}

export const SAMPLE_STEPS: Step[] = [
  {
    title: "Open your provider",
    action: { kind: "link", url: "https://example.com/key", label: "Open" },
  },
  { title: "Click Create key", action: { kind: "confirm", label: "Created" } },
];

export function makeTaskItem(overrides: Partial<CaptainTaskItem> = {}): CaptainTaskItem {
  return {
    key: "GAME-5",
    title: "Verify Unity builds",
    status: "in_progress",
    ready: false,
    crew: { threadId: "thr_crew1", role: "Implement", state: "idle" },
    updatedAt: Date.now() - 3 * 86_400_000,
    ...overrides,
  };
}

export function makeDriveFile(
  path: string,
  excerpt: string | null = `# ${path}\n\nBody`,
  overrides: Partial<DriveFileItem> = {},
): DriveFileItem {
  const segments = path.split("/");
  return {
    path,
    name: segments.at(-1)!,
    folder: segments.length > 1 ? segments.slice(0, -1).join("/") : null,
    modifiedAt: Date.now(),
    excerpt,
    ...overrides,
  };
}

export function makeShipSummary(overrides: Partial<ShipSummary> = {}): ShipSummary {
  const head = overrides.head ?? SHIP_HEAD;
  return {
    path: "pr",
    head,
    mergeBase: SHIP_MERGE_BASE,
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
    ...overrides,
  };
}

export function makeShipAsk(
  summary: ShipSummary | null,
  overrides: Partial<AskItem> = {},
): AskItem {
  return makeAsk({
    askKind: "ship",
    text: `Ship ${overrides.task ?? "BBP-282"}: Ship ask banner layout`,
    detail: "Review passed.",
    options: ["Ship", "Hold"],
    task: "BBP-282",
    since: Date.now() - 60_000,
    head: summary?.head ?? SHIP_HEAD,
    verdict: "passed",
    shipPath: summary?.path ?? "pr",
    ship: summary === null ? null : toShipPreview(summary),
    captainProjectId: "proj_home",
    ...overrides,
  });
}

export function makeRoutine(overrides: Partial<RoutineRow> = {}): RoutineRow {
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
    ...overrides,
  };
}

export async function loadCaptainSlots() {
  const app = await loadPluginApp(() => import("../src/app/app.tsx"));
  return {
    app,
    banner: app.composerCustomizations.find((each) => each.id === "needs-you")!.banners![0]!,
    overview: app.tabs.find((each) => each.id === "overview")!,
    headerRow: app.threadHeaderRows.find((each) => each.id === "captain-crew")!,
    adoptOverlay: app.appOverlays.find((each) => each.id === "adopt")!,
    adoptAction: app.threadActions.find((each) => each.id === "adopt")!,
    hideAction: app.threadActions.find((each) => each.id === "hide")!,
    crewModels: app.settingsSections.find((each) => each.id === "crew-models")!,
    captainIcons: app.settingsSections.find((each) => each.id === "captain-icons")!,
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
}

type RenderBannerOptions = {
  threadId?: string;
  captains?: string[];
  asks?: QueueItem[] | (() => QueueItem[]);
  crew?: QueueItem[] | (() => QueueItem[]);
  notes?: QueueItem[] | (() => QueueItem[]);
  tasks?: CaptainTaskItem[] | (() => CaptainTaskItem[]);
  rpc?: Record<string, (...args: never[]) => unknown>;
  sdk?: unknown;
  openUrl?: (url: string) => boolean;
  context?: { projectId?: string; threadId?: string };
  panelTabs?: unknown;
  sidebarSplitLayout?: unknown;
  pluginId?: string;
};

const readList = <T>(source?: T[] | (() => T[])): T[] =>
  typeof source === "function" ? source() : (source ?? []);

export function buildBannerRpc(options: RenderBannerOptions) {
  return {
    captains: () => ({ ids: options.captains ?? [CAPTAIN] }),
    asks: () => ({ items: readList(options.asks) }),
    crew: () => ({ items: readList(options.crew) }),
    notes: () => ({ items: readList(options.notes) }),
    activeTasks: () => {
      const list = readList(options.tasks);
      return {
        tasks: list,
        total: list.length,
        truncated: false,
        crewError: null,
        unavailable: [],
      };
    },
    resolveAsk: () => ({ state: "answered", warnings: [] }),
    defer: () => ({ snoozedUntil: null, skipOrder: null }),
    dismiss: () => ({ dismissedAt: Date.now() }),
    seeNote: () => ({ seenAt: Date.now() }),
    reopenBrowser: () => ({ state: "sent" }),
    shipReview: () => ({ summary: null, unavailableReason: "no test fixture" }),
    ...options.rpc,
  };
}

export function renderCaptainBanner(
  banner: CaptainSlots["banner"],
  options: RenderBannerOptions = {},
) {
  const extra: Record<string, unknown> = {};
  if (options.pluginId !== undefined) extra["pluginId"] = options.pluginId;
  if (options.context !== undefined) extra["context"] = options.context;
  if (options.sdk !== undefined) extra["sdk"] = options.sdk;
  if (options.panelTabs !== undefined) extra["experimental_panelTabs"] = options.panelTabs;
  if (options.sidebarSplitLayout !== undefined) {
    extra["sidebarSplitLayout"] = options.sidebarSplitLayout;
  }
  const slot = renderSlot(banner as never, {} as never, {
    experimental_rpcContract: captainContract,
    composer: {
      scope: {
        kind: "thread",
        threadId: options.threadId ?? CAPTAIN,
        projectId: options.context?.projectId ?? "proj_home",
        environmentId: null,
      },
    },
    experimental_panel: { openTab: () => true },
    openUrl: options.openUrl ?? (() => true),
    rpc: buildBannerRpc(options) as never,
    ...extra,
  });
  const calls = slot.inspection.rpcCalls;
  const of = (method: string) => calls.filter((call) => call.method === method);
  const inputsOf = (method: string) => of(method).map((call) => call.input);
  return { slot, calls, of, inputsOf };
}

type RenderOverviewOptions = {
  threadId?: string;
  pluginId?: string | null;
  tabVisible?: boolean;
  external?: boolean;
  connection?: "connected" | "reconnecting";
  panelTabs?: unknown;
  rpc: Record<string, (...args: never[]) => unknown>;
};

export function renderCaptainOverview(
  overview: CaptainSlots["overview"],
  options: RenderOverviewOptions,
) {
  const threadId = options.threadId ?? CAPTAIN;
  return renderSlot(overview as never, { threadId, environment: null } as never, {
    experimental_rpcContract: captainContract,
    ...(options.pluginId === null ? {} : { pluginId: options.pluginId ?? "captain" }),
    ...(options.tabVisible === undefined ? {} : { tabVisible: options.tabVisible }),
    ...(options.connection === undefined ? {} : { realtimeConnectionState: options.connection }),
    openFilePreview: () => true,
    openFileExternally: () => true,
    canOpenFileExternally: () => options.external ?? true,
    experimental_panel: { selectTab: () => true },
    experimental_panelTabs: (options.panelTabs ?? {
      open: true,
      selectedKey: "overview",
      tabs: [
        { key: "info", title: "Info", status: null, closable: false, detail: { kind: "info" } },
      ],
    }) as never,
    rpc: options.rpc as never,
  });
}

export function mockMatchMedia(matches: boolean | ((query: string) => boolean)) {
  const fn = typeof matches === "function" ? matches : () => matches;
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: fn(query),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  return () => {
    window.matchMedia = original;
  };
}

export function mockResizeObserver(options?: {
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
      observe(target: Element) {
        subs.get(this.#cb)?.push(target);
        options?.onObserve?.(target, this.#cb, this as never);
      }
      unobserve() {}
      disconnect() {
        subs.delete(this.#cb);
      }
    },
  );
  return {
    subs,
    notify(entryFor: (target: Element) => Partial<ResizeObserverEntry> = (target) => ({ target })) {
      act(() => {
        for (const [cb, targets] of subs) {
          cb(
            targets.map(
              (target) => Object.assign({ target }, entryFor(target)) as ResizeObserverEntry,
            ),
            {} as ResizeObserver,
          );
        }
      });
    },
  };
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

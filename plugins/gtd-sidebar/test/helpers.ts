import type {
  ExperimentalSidebarNavigationItem,
  PluginSidebarThread,
  PluginSidebarThreadsState,
} from "@get-bb/plugin-sdk/app";
import {
  createFakePluginHost,
  makeQueueEntry,
  type CreateFakePluginHostOptions,
} from "@get-bb/plugin-sdk/testing";
import { installDom } from "@bb-plugins/testing";
import type { LifecycleApi } from "../hooks/use-lifecycle.ts";
import type { ListGate } from "../hooks/use-list-gate.ts";

/**
 * Shared test factories, DOM shims, and plugin harnesses for `gtd-sidebar`.
 */

export const CAPTAIN_RUNNING_PLUGINS = [
  { id: "captain", enabled: true, status: "running" },
] as const;

/** `sdk.threads.queue` with no message waiting anywhere. */
export const EMPTY_QUEUE = { list: async () => [] };

/** bb's reason for a turn its concurrency limit holds. */
export const SLOTS = "16 of 16 running on host Dev PC";

type QueueEntry = ReturnType<typeof makeQueueEntry>;

/** A message in bb's queue, simply next in line unless `overrides` say more, in the state bb gives it. */
export const message = (threadId: string, overrides: Partial<QueueEntry> = {}): QueueEntry => {
  const entry = makeQueueEntry({ id: `msg_${threadId}`, threadId, waitingOn: null, ...overrides });
  const state =
    entry.failureReason !== null
      ? "failed_exhausted"
      : entry.sendAt !== null
        ? "scheduled"
        : entry.waitingOn !== null
          ? "waiting"
          : "queued";
  return { ...entry, state };
};

/** `answer`, or a rejection once `signal` aborts, as a fetch gives. */
export const likeFetch = <T>(signal: AbortSignal | undefined, answer: () => Promise<T>) =>
  new Promise<T>((resolve, reject) => {
    signal?.throwIfAborted();
    signal?.addEventListener("abort", () => reject(signal.reason));
    answer().then(resolve, reject);
  });

/** One bb's concurrency limit holds. */
export const heldMessage = (threadId: string, overrides: Partial<QueueEntry> = {}) =>
  message(threadId, {
    waitingOn: { kind: "plugin", pluginId: "concurrency-limit", reason: SLOTS },
    ...overrides,
  });

/** bb's news to `threadId` of how a child's turn ended, which it gathers for two seconds. */
export const notice = (
  threadId: string,
  child: string,
  status: "completed" | "failed" | "interrupted",
  waitingOn: QueueEntry["waitingOn"] = { kind: "time" },
) =>
  message(threadId, {
    waitingOn,
    sendAt: waitingOn?.kind === "time" ? 2_000 : null,
    systemNotice: {
      kind: `child-${status}`,
      subject: {
        kind: "thread",
        threadId: child,
        threadName: child,
        outcomes: [{ threadId: child, status }],
      },
    },
  });

/** A hidden worker of the thread `parent`. */
export const worker = (id: string, status: string, overrides: object = {}) => ({
  id,
  parentThreadId: "parent",
  lifecycleOwnerThreadId: null,
  visibility: "hidden",
  status,
  ...overrides,
});

export function makeSidebarThread(
  id: string,
  overrides?: Partial<PluginSidebarThread>,
): PluginSidebarThread;
export function makeSidebarThread(overrides?: Partial<PluginSidebarThread>): PluginSidebarThread;
export function makeSidebarThread(
  idOrOverrides: string | Partial<PluginSidebarThread> = "thr_1",
  maybeOverrides: Partial<PluginSidebarThread> = {},
): PluginSidebarThread {
  const overrides = typeof idOrOverrides === "string" ? maybeOverrides : idOrOverrides;
  const id = typeof idOrOverrides === "string" ? idOrOverrides : (overrides.id ?? "thr_1");
  const title = overrides.title ?? id;
  return {
    id,
    projectId: "one",
    title,
    titleFallback: null,
    parentNotifications: "auto",
    parentThreadId: null,
    sectionId: null,
    originKind: null,
    originPluginId: null,
    providerId: "codex",
    hasPendingInteraction: false,
    activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 },
    indicator: "none",
    indicatorLabel: null,
    isUnread: false,
    isPinned: false,
    isArchived: false,
    environment: null,
    host: null,
    displayTitle: overrides.title ?? overrides.titleFallback ?? title,
    lifecycleOwnerThreadId: null,
    sourceThreadId: null,
    status: "idle",
    runtimeStatus: "idle",
    queuedWork: "none",
    pinnedAt: null,
    pinSortKey: null,
    archivedAt: null,
    href: "",
    isHidden: false,
    createdAt: 100,
    updatedAt: 100,
    lastReadAt: 100,
    latestAttentionAt: 100,
    experimental_statusChangedAt: 100,
    experimental_workEnvironmentIds: [],
    ...overrides,
  };
}

export function makeSettledThread(
  id: string,
  overrides: Partial<PluginSidebarThread> = {},
): PluginSidebarThread {
  return makeSidebarThread(id, {
    isArchived: true,
    archivedAt: Date.now() - 60_000,
    ...overrides,
  });
}

export function makeSidebarProjects(
  entries: readonly { id: string; name: string; href?: string; settingsHref?: string }[] = [
    { id: "one", name: "One" },
    { id: "two", name: "Two" },
  ],
): PluginSidebarThreadsState["projects"] {
  return entries.map(({ id, name, href = "", settingsHref = "" }) => ({
    id,
    name,
    isPersonal: false,
    href,
    settingsHref,
  }));
}

export function makeLifecycleApi<T extends Partial<LifecycleApi> = Record<never, never>>(
  snoozedIds: readonly string[] = [],
  overrides: T = {} as T,
  wakeAt = Date.now() + 3_600_000,
): LifecycleApi & T {
  return {
    read: { name: "snoozes", state: "ready", retry() {} },
    shelfFor: (row) => (snoozedIds.includes(row.id) ? "snoozed" : "active"),
    canPark: () => true,
    wakeAtFor: () => wakeAt,
    snoozedAtFor: (row) => (snoozedIds.includes(row.id) ? wakeAt - 3_600_000 : null),
    snooze: () => {},
    snoozeSeveral: async () => ({ failed: [] }),
    unsnooze: () => {},
    tryUnsnooze: async () => {},
    ...overrides,
  };
}

/**
 * `use-list-gate` for suites about the loaded list, which mount and assert in
 * one go: the list draws at once. `list-loading.test.ts` runs the real gate.
 */
export async function withOpenGate() {
  const actual = await import("../hooks/use-list-gate.ts");
  const gate: ListGate = {
    open: true,
    known: true,
    countable: true,
    failed: "",
    retrying: false,
    retry() {},
  };
  return { ...actual, useListGate: () => gate };
}

export function makeNavItem(
  id: string,
  label: string,
  action: ExperimentalSidebarNavigationItem["action"],
  icon: "new-thread" | "search" | "extensions",
  overrides: Partial<ExperimentalSidebarNavigationItem> = {},
): ExperimentalSidebarNavigationItem {
  return {
    id,
    label,
    icon: { kind: "host", name: icon },
    action,
    isDisabled: false,
    isVisible: true,
    isLoading: false,
    pluginId: null,
    shortcut: null,
    badge: null,
    ...overrides,
  };
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: Deferred<T>["resolve"];
  let reject!: Deferred<T>["reject"];
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * bb's cached reads answer, then TanStack Query notifies on a zero-delay timer,
 * which fake timers hold until the clock advances.
 */
export async function flushFakeTimers(
  act: (callback: () => Promise<void> | void) => Promise<void>,
  advanceTimersByTime: (ms: number) => void,
  rounds = 2,
): Promise<void> {
  for (let round = 0; round < rounds; round++) {
    await act(async () => {});
    await act(async () => {
      advanceTimersByTime(0);
    });
  }
}

/**
 * Installs jsdom via `@bb-plugins/testing` and ensures `globalThis.Event`
 * matches jsdom's `window.Event` so dispatched DOM events satisfy jsdom checks.
 */
export function installReactDom(): { window: Window & typeof globalThis; document: Document } {
  installDom();
  const target = globalThis as unknown as Record<string, unknown>;
  const domWindow = globalThis.window as Window & typeof globalThis;
  target["Event"] = domWindow.Event;
  return { window: domWindow, document: domWindow.document };
}

export function setWindowMatchMedia(matches: (query: string) => boolean): () => void {
  const previous = window.matchMedia;
  window.matchMedia = (query) =>
    ({
      media: query,
      matches: matches(query),
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => true,
    }) as MediaQueryList;
  return () => {
    window.matchMedia = previous;
  };
}

export async function withElementAnimate<T>(
  animate: (...args: any[]) => unknown,
  run: () => Promise<T> | T,
): Promise<T> {
  const previous = Object.getOwnPropertyDescriptor(window.Element.prototype, "animate");
  Object.defineProperty(window.Element.prototype, "animate", {
    configurable: true,
    value: animate,
  });
  try {
    return await run();
  } finally {
    if (previous) Object.defineProperty(window.Element.prototype, "animate", previous);
  }
}

export interface InboxDomShimsOptions {
  /** Initial `(pointer: coarse)` media query match (default `false`). */
  coarsePointer?: boolean;
  /** Initial `(prefers-reduced-motion: reduce)` match (default `true`). */
  reducedMotion?: boolean;
  /** Scroll container `offsetHeight` in px (default `10_000`). */
  viewport?: number;
  /** Row `getBoundingClientRect().height` in px when non-zero (default `0`). */
  rowHeight?: number;
  /** Width returned for `[data-gtd-swipe-row]` and other elements when set. */
  clientWidth?: { swipeRow: number; fallback: number };
}

export interface InboxDomShims {
  window: Window & typeof globalThis;
  document: Document;
  layout: { viewport: number; rowHeight: number };
  setCoarsePointer: (next: boolean) => void;
  setReducedMotion: (next: boolean) => void;
}

function installInboxMatchMedia(
  domWindow: Window & typeof globalThis,
  initialCoarse: boolean,
  initialReduced: boolean,
) {
  let coarsePointer = initialCoarse;
  let reducedMotion = initialReduced;
  const mediaListeners = new Map<string, Set<() => void>>();
  const notify = (query: string) => {
    for (const listener of mediaListeners.get(query) ?? []) listener();
  };
  domWindow.matchMedia = (query) =>
    ({
      get matches() {
        if (query === "(prefers-reduced-motion: reduce)") return reducedMotion;
        if (query === "(pointer: coarse)") return coarsePointer;
        return false;
      },
      media: query,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener(_type: string, listener: EventListenerOrEventListenerObject) {
        if (typeof listener !== "function") return;
        let set = mediaListeners.get(query);
        if (set === undefined) {
          set = new Set();
          mediaListeners.set(query, set);
        }
        set.add(listener as () => void);
      },
      removeEventListener(_type: string, listener: EventListenerOrEventListenerObject) {
        if (typeof listener !== "function") return;
        mediaListeners.get(query)?.delete(listener as () => void);
      },
      dispatchEvent: () => true,
    }) as MediaQueryList;
  return {
    setCoarsePointer(next: boolean) {
      coarsePointer = next;
      notify("(pointer: coarse)");
    },
    setReducedMotion(next: boolean) {
      reducedMotion = next;
      notify("(prefers-reduced-motion: reduce)");
    },
  };
}

function installInboxLayoutBoxes(
  domWindow: Window & typeof globalThis,
  options: InboxDomShimsOptions,
) {
  const layout = { viewport: options.viewport ?? 10_000, rowHeight: options.rowHeight ?? 0 };
  Object.defineProperty(domWindow.HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute("data-gtd-thread-scroll") ? layout.viewport : 0;
    },
  });
  if (options.clientWidth !== undefined) {
    const { swipeRow, fallback } = options.clientWidth;
    Object.defineProperty(domWindow.HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute("data-gtd-swipe-row") ? swipeRow : fallback;
      },
    });
  }
  const jsdomRect = domWindow.Element.prototype.getBoundingClientRect;
  domWindow.Element.prototype.getBoundingClientRect = function (this: Element) {
    if (layout.rowHeight === 0 || !this.hasAttribute("data-gtd-row")) return jsdomRect.call(this);
    const height = layout.rowHeight;
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      width: 240,
      height,
      right: 240,
      bottom: height,
    } as DOMRect;
  };
  return layout;
}

/**
 * Installs jsdom plus the browser APIs (`matchMedia`, `ResizeObserver`,
 * `IntersectionObserver`, `requestAnimationFrame`, `animate`, layout boxes)
 * needed to mount `ThreadInbox` and `CapyNavigation` in Node tests.
 */
export function installInboxDomShims(options: InboxDomShimsOptions = {}): InboxDomShims {
  const { window: domWindow, document: domDocument } = installReactDom();
  domWindow.HTMLElement.prototype.scrollIntoView = () => {};
  domWindow.Element.prototype.getAnimations = () => [];
  Object.defineProperty(domWindow.Element.prototype, "animate", {
    configurable: true,
    value: () => ({ finished: Promise.resolve(), cancel() {} }),
  });

  const raf: typeof requestAnimationFrame = (callback) =>
    setTimeout(() => callback(performance.now()), 0) as unknown as number;
  const caf: typeof cancelAnimationFrame = (handle) => clearTimeout(handle);
  globalThis.requestAnimationFrame = raf;
  globalThis.cancelAnimationFrame = caf;
  domWindow.requestAnimationFrame = raf;
  domWindow.cancelAnimationFrame = caf;

  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  globalThis.IntersectionObserver = class implements IntersectionObserver {
    readonly root = null;
    readonly rootMargin = "0px";
    readonly scrollMargin = "0px";
    readonly thresholds = [0];
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  };
  Object.defineProperty(globalThis, "SVGGeometryElement", {
    configurable: true,
    value: class extends domWindow.SVGElement {},
  });

  const media = installInboxMatchMedia(
    domWindow,
    options.coarsePointer ?? false,
    options.reducedMotion ?? true,
  );
  const layout = installInboxLayoutBoxes(domWindow, options);

  return {
    window: domWindow,
    document: domDocument,
    layout,
    ...media,
  };
}

export interface FakeNativeBridge {
  posted: unknown[];
  emit: (event: unknown) => void;
  listenerCount: () => number;
  uninstall: () => void;
}

export function installFakeNativeBridge(
  capabilities: readonly string[] = ["haptic"],
): FakeNativeBridge {
  const posted: unknown[] = [];
  const listeners = new Set<(event: unknown) => void>();
  (window as { bb?: unknown }).bb = {
    native: {
      bridgeVersion: 5,
      capabilities: [...capabilities],
      post: (message: unknown) => posted.push(message),
      subscribe: (cb: (event: unknown) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    },
  };
  return {
    posted,
    emit(event: unknown) {
      for (const listener of listeners) listener(event);
    },
    listenerCount() {
      return listeners.size;
    },
    uninstall() {
      delete (window as { bb?: unknown }).bb;
    },
  };
}

export function dispatchTouch(
  target: Element,
  type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
  touches: readonly { clientX: number; clientY: number }[] = [],
): Event {
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", {
    value: type === "touchend" || type === "touchcancel" ? [] : [...touches],
  });
  target.dispatchEvent(event);
  return event;
}

export type GtdPluginHost = ReturnType<typeof createFakePluginHost>;

/**
 * Loads `gtd-sidebar`'s server plugin into a fake host, runs `run`, and always
 * disposes the host. Imports `../server.ts` lazily so pure client/unit tests
 * using this module never load SQLite or server dependencies.
 */
export async function withGtdPlugin<T>(
  options: Omit<CreateFakePluginHostOptions, "pluginId">,
  run: (host: GtdPluginHost) => Promise<T> | T,
): Promise<T>;
export async function withGtdPlugin<T>(run: (host: GtdPluginHost) => Promise<T> | T): Promise<T>;
export async function withGtdPlugin<T>(
  optionsOrRun:
    | Omit<CreateFakePluginHostOptions, "pluginId">
    | ((host: GtdPluginHost) => Promise<T> | T),
  maybeRun?: (host: GtdPluginHost) => Promise<T> | T,
): Promise<T> {
  const options = typeof optionsOrRun === "function" ? {} : optionsOrRun;
  const run = typeof optionsOrRun === "function" ? optionsOrRun : maybeRun!;
  const { default: plugin } = await import("../server.ts");
  const host = createFakePluginHost({
    ...options,
    pluginId: "gtd-sidebar",
    sdk: {
      subscribe: () => () => {},
      ...options.sdk,
      threads: { list: async () => [], queue: EMPTY_QUEUE, ...options.sdk?.threads },
    },
  });
  await plugin(host.bb);
  try {
    return await run(host);
  } finally {
    await host.harness.lifecycle.dispose();
  }
}

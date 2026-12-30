// Imported by path, not by package name: the copy under vendor/ carries changes
// upstream does not ship (see vendor/README.md), and a path import is the only
// form both Bun and the npm install bb runs for a `git:` source resolve the same
// way.
import {
  loadAnnotations,
  saveAnnotations,
  type AgentationProps,
  type Annotation,
} from "../vendor/agentation/dist/index.mjs";

import type { BbContext, StoredAnnotation } from "./afs.ts";
import { selectOrphans, withoutBundleSource } from "./annotation-hygiene.ts";
import { changeConcernsSession, STREAM_RETRY_MS, STREAM_SILENCE_MS } from "./event-stream.ts";
import { createRpcClient } from "./plugin-rpc.ts";
import {
  labelForRoute,
  projectIdFromRoute,
  subscribeRouteChange,
  threadIdFromRoute,
} from "./route.ts";
import { pluginUiSurfaceFor } from "./plugin-ui-surface.ts";
import { seedAgentationThemeDefault } from "./theme.ts";
import {
  createCoalescingQueue,
  createKeyedRequestCache,
  createReconciledCursor,
  createSerialTaskQueue,
  deleteLocalAnnotation,
  isCurrentRouteRequest,
  recordPushAcknowledgement,
  recordSnapshotAcknowledgement,
  shouldRequeueOperation,
  stableAnnotationSignature,
  toolbarTextFieldIsBusy,
  upsertLocalAnnotation,
} from "./toolbar-sync.ts";
import type { rpcContract } from "../server.ts";

/** Coalesce a burst of toolbar callbacks into one write. */
const FLUSH_DEBOUNCE_MS = 250;
/** Safety-net poll interval while the event stream is healthy. Every (re)open
 *  pulls on `hello`, so this only covers a change frame lost in transit. */
const IDLE_POLL_MS = 300_000;
/** Poll interval when the event stream is unavailable. */
const FALLBACK_POLL_MS = 4_000;
/** Longest wait between attempts to reopen a stream that closed for good. */
const STREAM_REOPEN_MAX_MS = 60_000;
/** `EventSource.CLOSED`: the stream gave up and will not reconnect itself. */
const EVENT_SOURCE_CLOSED = 2;
/** Delay before retrying a write that failed, so a down backend is not hammered. */
const RETRY_DELAY_MS = 4_000;

/** Element the toolbar renders into; its UI lives in this host's open shadow root. */
const TOOLBAR_HOST = "agentation-toolbar";

/** Per-route record of which annotation ids the server has already accepted. */
const SYNCED_KEY_PREFIX = "bb-agentation-synced-";

/** Set while the server last said the toolbar is on, so the next load shows it at once. */
const TOOLBAR_ON_KEY = "bb-agentation-toolbar-on";

/** Fields this plugin adds on the server and the toolbar has no use for. */
const SERVER_ONLY_FIELDS = [
  "bb",
  "seq",
  "sessionId",
  "resolution",
  "createdAt",
  "updatedAt",
] as const;

export type ToolbarView = Readonly<{
  key: string;
  props: Readonly<
    Pick<
      AgentationProps,
      "onAnnotationAdd" | "onAnnotationUpdate" | "onAnnotationDelete" | "onAnnotationsClear"
    > & { className: "bb-agentation-toolbar" }
  >;
}> | null;

type PageMeta = {
  url: string;
  route: string;
  title: string;
  threadId: string | null;
  projectId: string | null;
};

type QueuedUpsert = {
  annotation: Annotation;
  bb: BbContext;
  page: PageMeta;
  revision: number;
};

type QueuedDelete = {
  id: string;
  page: PageMeta;
  revision: number;
};

type FlushGroup = {
  page: PageMeta;
  upserts: QueuedUpsert[];
  deletes: QueuedDelete[];
};

function pageMeta(): PageMeta {
  const route = window.location.pathname;
  return {
    url: window.location.href,
    route,
    title: document.title || route,
    threadId: threadIdFromRoute(route),
    projectId: projectIdFromRoute(route),
  };
}

/**
 * Ignore clicks on the toolbar's own chrome when tracking the last target. A
 * document listener sees clicks inside the shadow root retargeted to the host;
 * tooltips portal to document.body under `data-feedback-toolbar`.
 */
export function isToolbarChrome(element: Element | null): boolean {
  return Boolean(element?.closest(`${TOOLBAR_HOST}, [data-feedback-toolbar]`));
}

/**
 * Whether the toolbar holds work a remount would destroy.
 *
 * The annotation popup keeps typed text in component state, so remounting
 * throws it away — and a remount is most likely during watch mode, exactly
 * when an agent resolves other annotations while the user writes the next
 * one. The toolbar keeps a textarea mounted even with no popup open, so the
 * presence of one says nothing; what matters is whether it currently holds a
 * draft or the caret. An empty, unfocused field has nothing to lose.
 */
export function toolbarIsBusy(): boolean {
  for (const host of document.querySelectorAll(TOOLBAR_HOST)) {
    const root = host.shadowRoot;
    if (!root) continue;
    for (const field of root.querySelectorAll("textarea")) {
      const rect = field.getBoundingClientRect();
      if (
        toolbarTextFieldIsBusy({
          value: field.value,
          focused: root.activeElement === field,
          width: rect.width,
          height: rect.height,
          readOnly: field.readOnly,
          settingsField: Boolean(field.closest("[data-agentation-settings-panel]")),
        })
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * What the toolbar should have in localStorage, given the server's view.
 *
 * `timestamp` is load-bearing: the toolbar drops anything older than its
 * seven-day retention window when it reads storage back, so an annotation
 * written here with a stale timestamp silently never appears.
 */
function toLocalAnnotation(stored: StoredAnnotation): Annotation {
  const clean: Record<string, unknown> = { ...stored };
  for (const field of SERVER_ONLY_FIELDS) delete clean[field];
  return clean as unknown as Annotation;
}

/**
 * Which annotation ids the server has accepted for a route.
 *
 * Reconcile has to tell two indistinguishable cases apart: an annotation the
 * server has never seen (typed just before a reload, or stranded by a failed
 * push — it must be kept and re-sent) and one the server had and no longer has
 * (deleted from the panel — it must go). The server's current list cannot
 * answer that, because the id is absent in both. This ledger can, and it
 * survives a reload because it lives beside the toolbar's own storage.
 */
function loadSynced(route: string): Set<string> {
  try {
    const raw = localStorage.getItem(`${SYNCED_KEY_PREFIX}${route}`);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

function saveSynced(route: string, ids: Iterable<string>): void {
  try {
    localStorage.setItem(`${SYNCED_KEY_PREFIX}${route}`, JSON.stringify([...ids]));
  } catch {
    // Storage full or disabled. Losing the ledger costs a resurrected
    // annotation at worst, never a lost one.
  }
}

/** Whether `route` already has local annotations persisted in browser storage. */
export function hasLocalAnnotations(route: string): boolean {
  try {
    return loadAnnotations<Annotation>(route).length > 0;
  } catch {
    return false;
  }
}

function toolbarWasOn(): boolean {
  try {
    return localStorage.getItem(TOOLBAR_ON_KEY) !== null;
  } catch {
    return false;
  }
}

function rememberToolbarOn(on: boolean): void {
  try {
    if (on) localStorage.setItem(TOOLBAR_ON_KEY, "1");
    else localStorage.removeItem(TOOLBAR_ON_KEY);
  } catch {
    // Without storage the toolbar only waits for the server on each load.
  }
}

function report(message: string, error: unknown): void {
  console.warn(`[agentation] ${message}:`, error);
}

class ToolbarController {
  private readonly pluginId: string;
  private readonly publish: (view: ToolbarView) => void;
  private readonly rpc: ReturnType<typeof createRpcClient<typeof rpcContract>>;
  private readonly lifetime = new AbortController();

  private disposed = false;
  /** Null until the server says whether the toolbar is on. */
  private enabled: boolean | null = toolbarWasOn() ? true : null;
  private meta = pageMeta();
  private routeRevision = 0;
  private sessionId: string | null = null;
  private readonly cursor = createReconciledCursor();
  private mountKey = 0;
  private pendingWrites = 0;
  private streamHealthy = false;
  private reconcileDeferred = false;
  private lastTarget: Element | null = null;
  private localMutationRevision = 0;

  // Queued work carries the page it was made on. bb can navigate between a
  // toolbar callback and the debounced flush that follows it, and an annotation
  // must land in the session for the page it describes, not for whatever page
  // the user happens to be looking at when the write finally goes out.
  private readonly upsertQueue = new Map<string, QueuedUpsert>();
  private readonly deleteQueue = new Map<string, QueuedDelete>();
  // Unlike the live queues, this ledger retains revisions after extraction so
  // an older failed request cannot overwrite newer work already waiting in the
  // serialized mutation queue.
  private readonly latestRevisionById = new Map<string, number>();
  private readonly clearedThroughByRoute = new Map<string, number>();
  private readonly sessionsByRoute = createKeyedRequestCache<string, string>();
  private readonly mutationQueue = createSerialTaskQueue();
  private readonly pullQueue: ReturnType<typeof createCoalescingQueue>;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private stopWatchingRoute: (() => void) | null = null;
  private stream: EventSource | null = null;
  private streamWatchdog: ReturnType<typeof setTimeout> | null = null;
  private reopenTimer: ReturnType<typeof setTimeout> | null = null;
  private reopenDelay = STREAM_RETRY_MS;

  constructor(pluginId: string, publish: (view: ToolbarView) => void) {
    this.pluginId = pluginId;
    this.publish = publish;
    this.rpc = createRpcClient<typeof rpcContract>(pluginId);
    this.pullQueue = createCoalescingQueue(
      () => this.pull(),
      () => this.schedulePoll(),
    );

    // Seed once; Agentation owns and persists every user change after this.
    seedAgentationThemeDefault(localStorage, document.documentElement.classList.contains("dark"));
  }

  start(): () => void {
    try {
      document.addEventListener("pointerdown", this.onPointerDown, {
        capture: true,
        signal: this.lifetime.signal,
      });
      document.addEventListener(
        "visibilitychange",
        () => {
          if (document.hidden) return;
          if (window.location.pathname !== this.meta.route) void this.switchRoute();
          else void this.pullQueue.request();
        },
        { signal: this.lifetime.signal },
      );

      this.publishView();
      void this.initialize().catch((error: unknown) => {
        this.dispose();
        report("Could not start annotation toolbar", error);
      });
    } catch (error) {
      this.dispose();
      throw error;
    }

    return () => this.dispose();
  }

  private contextForNewAnnotation(): BbContext {
    const { pluginId, surface, surfaceId, navigationItemId } = pluginUiSurfaceFor(
      this.lastTarget,
      this.meta.route,
    );
    return {
      route: this.meta.route,
      pluginId,
      surface,
      surfaceId,
      ...(navigationItemId ? { navigationItemId } : {}),
      threadId: this.meta.threadId,
      projectId: this.meta.projectId,
      routeLabel: labelForRoute(this.meta.route),
    };
  }

  private readonly enqueueUpsert = (annotation: Annotation): void => {
    if (this.disposed) return;
    // Agentation has already updated its React state when this callback runs,
    // but its localStorage effect runs later. Mirror the authoritative local
    // delta now so a fast server echo cannot reconcile against the old row.
    saveAnnotations(
      this.meta.route,
      upsertLocalAnnotation(loadAnnotations<Annotation>(this.meta.route), annotation),
    );
    this.localMutationRevision += 1;
    this.latestRevisionById.set(annotation.id, this.localMutationRevision);
    this.upsertQueue.set(annotation.id, {
      annotation: withoutBundleSource(annotation),
      bb: this.contextForNewAnnotation(),
      page: this.meta,
      revision: this.localMutationRevision,
    });
    this.deleteQueue.delete(annotation.id);
    this.scheduleFlush();
  };

  private readonly enqueueDelete = (annotation: Annotation): void => {
    if (this.disposed) return;
    // Agentation keeps the row for its 150 ms exit animation. Its callback is
    // nevertheless the user's committed delete, so persistence must reflect
    // that intent before any RPC response can trigger reconciliation.
    saveAnnotations(
      this.meta.route,
      deleteLocalAnnotation(loadAnnotations<Annotation>(this.meta.route), annotation.id),
    );
    this.localMutationRevision += 1;
    this.latestRevisionById.set(annotation.id, this.localMutationRevision);
    this.upsertQueue.delete(annotation.id);
    this.deleteQueue.set(annotation.id, {
      id: annotation.id,
      page: this.meta,
      revision: this.localMutationRevision,
    });
    this.scheduleFlush();
  };

  private scheduleFlush(delayMs = FLUSH_DEBOUNCE_MS): void {
    if (this.disposed || this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, delayMs);
  }

  private async flush(): Promise<void> {
    if (this.disposed) return;
    if (this.upsertQueue.size === 0 && this.deleteQueue.size === 0) return;

    const byRoute = new Map<string, FlushGroup>();
    const bucket = (page: PageMeta): FlushGroup => {
      const existing = byRoute.get(page.route);
      if (existing) return existing;
      const created: FlushGroup = { page, upserts: [], deletes: [] };
      byRoute.set(page.route, created);
      return created;
    };

    for (const item of this.upsertQueue.values()) bucket(item.page).upserts.push(item);
    for (const item of this.deleteQueue.values()) bucket(item.page).deletes.push(item);
    this.upsertQueue.clear();
    this.deleteQueue.clear();

    await this.runMutation(async () => {
      for (const group of byRoute.values()) {
        const id = await this.sessionFor(group.page);
        if (this.disposed) return;
        if (!id) {
          this.requeue(group);
          this.scheduleFlush(RETRY_DELAY_MS);
          continue;
        }
        try {
          // Only the subsequent pull can reconcile edits made during this write.
          await this.rpc.call("pushAnnotations", {
            sessionId: id,
            includeAnnotations: false,
            upserts: group.upserts.map((item) => ({
              annotation: item.annotation,
              bb: item.bb,
            })),
            deletedIds: group.deletes.map((item) => item.id),
          });
          const synced = recordPushAcknowledgement(
            loadSynced(group.page.route),
            group.upserts.map((item) => item.annotation.id),
            group.deletes.map((item) => item.id),
          );
          // Keep successful deletes in the ledger until the next complete
          // server snapshot removes their stale local rows. Agentation waits
          // 150 ms for its exit animation before updating localStorage; a
          // fast delete response can therefore observe the old row. Dropping
          // the id here would misclassify that row as never-sent feedback and
          // immediately recreate the annotation.
          saveSynced(group.page.route, synced);
        } catch (error) {
          if (this.disposed) return;
          // Put the work back so the next flush retries it rather than
          // silently losing feedback the human already typed, and forget the
          // session: the most likely reason a push fails is that the server no
          // longer has it, and the retry should open a new one.
          this.requeue(group);
          this.sessionsByRoute.forget(group.page.route);
          if (group.page.route === this.meta.route) this.sessionId = null;
          // Without this the restored work waits for the user's next action,
          // and a non-empty queue also stops every reconcile — so the toolbar
          // would quietly stop showing agent decisions too.
          this.scheduleFlush(RETRY_DELAY_MS);
          report("Could not save annotation", error);
        }
      }
    });
  }

  private async runMutation(task: () => Promise<void>): Promise<void> {
    // Count queued work as busy too. Otherwise a reconcile could run between
    // Clear and the serialized RPC that makes that local state authoritative.
    this.pendingWrites += 1;
    try {
      await this.mutationQueue.run(task);
    } catch (error) {
      report("Could not complete an annotation mutation", error);
    } finally {
      this.pendingWrites -= 1;
      // Mutation cursors can include unrelated agent decisions. Pull a full
      // snapshot only after the final queued mutation reaches the server.
      if (!this.disposed && this.pendingWrites === 0) void this.pullQueue.request();
    }
  }

  private requeue(group: FlushGroup): void {
    const clearedThrough = this.clearedThroughByRoute.get(group.page.route) ?? 0;

    for (const item of group.upserts) {
      const id = item.annotation.id;
      if (
        !shouldRequeueOperation(
          item.revision,
          clearedThrough,
          this.latestRevisionById.get(id) ?? null,
        )
      ) {
        continue;
      }
      this.upsertQueue.set(id, item);
      this.deleteQueue.delete(id);
    }
    for (const item of group.deletes) {
      if (
        !shouldRequeueOperation(
          item.revision,
          clearedThrough,
          this.latestRevisionById.get(item.id) ?? null,
        )
      ) {
        continue;
      }
      this.deleteQueue.set(item.id, item);
      this.upsertQueue.delete(item.id);
    }
  }

  /** The session for one page, opened once and reused. */
  private async resolveSession(
    page: PageMeta,
    activationRevision: number | null = null,
  ): Promise<{ id: string; freshSnapshot: boolean } | null> {
    if (this.disposed) return null;
    const known = this.sessionsByRoute.get(page.route);
    if (known) {
      if (
        activationRevision !== null &&
        isCurrentRouteRequest(page.route, activationRevision, this.meta.route, this.routeRevision)
      ) {
        this.sessionId = known;
      }
      return { id: known, freshSnapshot: false };
    }

    try {
      let openedAnnotations: StoredAnnotation[] | null = null;
      let openedCursor = 0;
      let openedToolbarEnabled = true;
      const id = await this.sessionsByRoute.getOrCreate(page.route, async () => {
        this.lifetime.signal.throwIfAborted();
        const result = await this.rpc.call("openSession", {
          url: page.url,
          route: page.route,
          title: page.title,
          threadId: page.threadId,
          projectId: page.projectId,
        });
        openedAnnotations = result.annotations;
        openedCursor = result.cursor;
        openedToolbarEnabled = result.config.toolbarEnabled;
        return result.session.id;
      });
      if (this.disposed) return null;

      let freshSnapshot = false;
      // Background writes may open a session, but only the activation that is
      // still current may change the toolbar. A route revision distinguishes
      // A -> B -> A from the original, now-obsolete A request.
      if (
        activationRevision !== null &&
        isCurrentRouteRequest(page.route, activationRevision, this.meta.route, this.routeRevision)
      ) {
        this.sessionId = id;
        if (openedAnnotations !== null) {
          this.applyConfig(openedToolbarEnabled);
          const outcome = this.reconcile(openedAnnotations, page.route);
          this.reconcileDeferred = outcome === "deferred";
          this.cursor.observe(openedCursor, !this.reconcileDeferred);
          freshSnapshot = true;
        }
      }
      return { id, freshSnapshot };
    } catch (error) {
      if (!this.disposed) report("Could not open an annotation session", error);
      return null;
    }
  }

  private async sessionFor(page: PageMeta): Promise<string | null> {
    return (await this.resolveSession(page, null))?.id ?? null;
  }

  private async ensureSession(revision = this.routeRevision): Promise<string | null> {
    const page = this.meta;
    const resolved = await this.resolveSession(page, revision);
    if (
      !this.disposed &&
      resolved &&
      !resolved.freshSnapshot &&
      isCurrentRouteRequest(page.route, revision, this.meta.route, this.routeRevision)
    ) {
      // Joined an open started by background work or an obsolete activation,
      // or reused a cached session without a fresh snapshot.
      void this.pullQueue.request();
    }
    return resolved?.id ?? null;
  }

  /**
   * Make the browser agree with the server.
   *
   * The toolbar owns its own localStorage, so the only honest way to show it an
   * agent's decision is to write that storage and remount it — it re-reads on
   * mount and already drops resolved and dismissed items.
   *
   * Returns "deferred" when the browser is the fresher of the two, or is busy.
   * The caller must not advance its cursor on a deferred result, or the change
   * it just skipped would never be offered again.
   */
  private reconcile(
    annotations: StoredAnnotation[],
    route: string,
  ): "applied" | "in-sync" | "deferred" {
    if (this.disposed) return "deferred";
    // The route may have changed while the request was in flight; writing the
    // old page's annotations into the new page's storage would be worse than
    // waiting for the next poll.
    if (route !== this.meta.route) return "deferred";
    if (this.pendingWrites > 0 || this.upsertQueue.size > 0 || this.deleteQueue.size > 0) {
      return "deferred";
    }
    if (toolbarIsBusy()) return "deferred";

    const open = annotations.filter(
      (annotation) => annotation.status !== "resolved" && annotation.status !== "dismissed",
    );
    const local = loadAnnotations<Annotation>(route);

    // Anything local the server has never accepted is feedback in flight, not
    // feedback the agent resolved. Overwriting storage with the server's view
    // would destroy it — the queue guard above only protects it while this
    // page lives, and the common way to lose it is a reload seconds after
    // typing. Keep it, and make sure it is on its way.
    const knownToServer = new Set(annotations.map((item) => item.id));
    const synced = loadSynced(route);
    const orphans = selectOrphans(local, knownToServer, synced);
    for (const orphan of orphans) this.enqueueUpsert(orphan);

    const next = [...open.map(toLocalAnnotation), ...orphans];
    // A complete snapshot acknowledges remote-originated rows too. Without
    // this, another open bb window can receive an annotation, then recreate it
    // as an "unsent orphan" as soon as the originating window deletes it.
    // Missing ids are pruned only after `selectOrphans` consumed the previous
    // ledger as deletion tombstones above.
    saveSynced(route, recordSnapshotAcknowledgement(knownToServer));

    // The browser may retain an unusable bundle `sourceFile` that we
    // deliberately do not send to the server. Compare the same sanitized
    // shape on both sides so that this local-only detail does not remount and
    // collapse Agentation after an Add.
    if (
      stableAnnotationSignature(next.map(withoutBundleSource)) ===
      stableAnnotationSignature(local.map(withoutBundleSource))
    ) {
      return "in-sync";
    }

    saveAnnotations(route, next);
    this.publishView();
    return "applied";
  }

  private applyConfig(nextEnabled: boolean): void {
    if (nextEnabled === this.enabled) return;
    this.enabled = nextEnabled;
    rememberToolbarOn(nextEnabled);
    this.publishView();
  }

  private publishView(): void {
    if (this.disposed || this.enabled === null) return;
    if (!this.enabled) {
      this.publish(null);
      return;
    }

    this.mountKey += 1;
    this.publish({
      key: `${this.meta.route}#${this.mountKey}`,
      props: {
        className: "bb-agentation-toolbar",
        onAnnotationAdd: this.enqueueUpsert,
        onAnnotationUpdate: this.enqueueUpsert,
        onAnnotationDelete: this.enqueueDelete,
        onAnnotationsClear: () => {
          if (this.disposed) return;
          // Upstream delays storage cleanup for its staggered clear animation.
          // The callback is the committed local action, so publish the empty
          // projection immediately and let its internal animation continue.
          saveAnnotations(this.meta.route, []);
          void this.clearOnServer();
        },
      },
    });
  }

  private async clearOnServer(): Promise<void> {
    const page = this.meta;
    const activationRevision = this.routeRevision;
    this.localMutationRevision += 1;
    const clearRevision = this.localMutationRevision;
    this.clearedThroughByRoute.set(page.route, clearRevision);
    // "Clear all" is scoped to the page the toolbar is showing, so only that
    // page's queued work is abandoned.
    for (const [id, item] of this.upsertQueue) {
      if (item.page.route === page.route) this.upsertQueue.delete(id);
    }
    for (const [id, item] of this.deleteQueue) {
      if (item.page.route === page.route) this.deleteQueue.delete(id);
    }
    let clearSucceeded = false;
    await this.runMutation(async () => {
      // Resolve the session after older queued writes. A failed older push may
      // have invalidated the id that was current when Clear was clicked.
      const id = await this.sessionFor(page);
      if (this.disposed || !id) return;
      try {
        await this.rpc.call("clearSessionAnnotations", {
          sessionId: id,
        });
        saveSynced(page.route, []);
        clearSucceeded = true;
      } catch (error) {
        report("Could not clear annotations", error);
      }
    });
    if (
      !this.disposed &&
      !clearSucceeded &&
      isCurrentRouteRequest(page.route, activationRevision, this.meta.route, this.routeRevision)
    ) {
      // Agentation cleared its local state before calling us. The server did
      // not change, so an ordinary pull at the old cursor would say unchanged
      // and leave a false zero. Reset this active route's read cursor to force
      // the authoritative server snapshot back into local storage.
      this.cursor.reset();
      void this.pullQueue.request();
    }
  }

  private async pull(): Promise<void> {
    if (this.disposed) return;
    if (document.hidden) return;
    if (!this.sessionId) {
      // The session could not be opened at mount, or a failed push dropped it.
      // The poll chain is the only thing still running at that point, so it has
      // to be what recovers — otherwise the toolbar stays mounted and inert for
      // the rest of the page's life, showing no agent decisions at all.
      await this.ensureSession();
      if (this.disposed || document.hidden || !this.sessionId) return;
    }
    const route = this.meta.route;
    const activeSessionId = this.sessionId;
    try {
      const result = await this.rpc.call("pullSession", {
        sessionId: activeSessionId,
        cursor: this.cursor.value(),
      });
      if (this.disposed) return;
      this.applyConfig(result.config.toolbarEnabled);
      if (route !== this.meta.route || activeSessionId !== this.sessionId) return;
      if (!result.changed || result.annotations === undefined) {
        this.reconcileDeferred = false;
        return;
      }
      if (!this.cursor.hasNewer(result.cursor)) return;
      // Hold the cursor back when the change could not be applied, so the next
      // poll offers it again instead of reporting "nothing new".
      const outcome = this.reconcile(result.annotations, route);
      this.reconcileDeferred = outcome === "deferred";
      this.cursor.observe(result.cursor, !this.reconcileDeferred);
    } catch (error) {
      report("Could not refresh annotations", error);
    }
  }

  private schedulePoll(): void {
    if (this.disposed) return;
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    // A held-back change has no second event coming — the stream already fired
    // for it — so keep checking often until it can be applied.
    const delay =
      this.streamHealthy && !this.reconcileDeferred && this.sessionId !== null
        ? IDLE_POLL_MS
        : FALLBACK_POLL_MS;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.pullQueue.request();
    }, delay);
  }

  /** Restart the silence watchdog. A relay can hold a dead stream open, and
   *  a stream that never says hello may be buffered whole, so a stream that
   *  stays quiet past two heartbeats is reopened. */
  private watchStream(): void {
    if (this.streamWatchdog !== null) clearTimeout(this.streamWatchdog);
    this.streamWatchdog = setTimeout(() => {
      this.streamWatchdog = null;
      this.reopenStream();
    }, STREAM_SILENCE_MS);
  }

  private closeStream(): void {
    this.stream?.close();
    this.stream = null;
    if (this.streamWatchdog !== null) clearTimeout(this.streamWatchdog);
    this.streamWatchdog = null;
  }

  /** Drop the stream, poll quickly meanwhile, and open a fresh one after a
   *  delay that doubles while attempts keep failing. */
  private reopenStream(): void {
    if (this.disposed) return;
    this.closeStream();
    this.streamHealthy = false;
    this.schedulePoll();
    if (this.reopenTimer !== null) return;
    const delay = this.reopenDelay;
    this.reopenDelay = Math.min(this.reopenDelay * 2, STREAM_REOPEN_MAX_MS);
    this.reopenTimer = setTimeout(() => {
      this.reopenTimer = null;
      this.connectStream();
    }, delay);
  }

  private connectStream(): void {
    if (this.disposed) return;
    let source: EventSource;
    try {
      source = new EventSource(`/api/v1/plugins/${encodeURIComponent(this.pluginId)}/http/events`);
    } catch (error) {
      report("Event stream unavailable, falling back to polling", error);
      return;
    }
    this.stream = source;
    this.watchStream();

    const alive = (): boolean => {
      if (this.disposed || this.stream !== source) return false;
      this.streamHealthy = true;
      this.reopenDelay = STREAM_RETRY_MS;
      this.watchStream();
      return true;
    };
    source.addEventListener("hello", () => {
      // Changes sent while the stream was down arrive with this pull.
      if (alive()) void this.pullQueue.request();
    });
    source.addEventListener("ping", () => {
      alive();
    });
    source.addEventListener("change", (event) => {
      if (!alive()) return;
      let change: unknown = null;
      try {
        change = JSON.parse((event as MessageEvent<string>).data);
      } catch {
        // An unreadable frame still means something changed.
      }
      if (changeConcernsSession(change, this.sessionId)) void this.pullQueue.request();
    });
    source.addEventListener("error", () => {
      if (this.disposed || this.stream !== source) return;
      this.streamHealthy = false;
      // EventSource reconnects a dropped connection on its own, but an answer
      // that is not a stream (the plugin reloading, the server restarting,
      // the tunnel's offline page) closes it for good. Reopen that one, or
      // the toolbar polls at the fallback rate until the page reloads.
      if (source.readyState === EVENT_SOURCE_CLOSED) this.reopenStream();
      else this.schedulePoll();
    });
  }

  private readonly onPointerDown = (event: Event): void => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (isToolbarChrome(target)) return;
    this.lastTarget = target;
  };

  private watchRoute(): void {
    if (this.disposed || this.stopWatchingRoute !== null) return;
    this.stopWatchingRoute = subscribeRouteChange(() => {
      if (this.disposed) return;
      if (window.location.pathname === this.meta.route) return;
      void this.switchRoute();
    });
  }

  private async switchRoute(): Promise<void> {
    // Adopt the new page synchronously, before any await: the route watcher
    // compares against `meta`, and a slow session round trip would otherwise
    // let the next navigation event start a second switch for the same page.
    const page = pageMeta();
    const revision = this.routeRevision + 1;
    this.routeRevision = revision;
    this.meta = page;
    this.sessionId = null;
    this.cursor.reset();
    this.reconcileDeferred = false;
    this.lastTarget = null;
    this.publishView();
    // Queued work carries the page it belongs to, so it does not have to be
    // drained before the switch — it will still reach the right session.
    void this.flush();
    const resolved = await this.resolveSession(page, revision);
    if (
      this.disposed ||
      !resolved ||
      !isCurrentRouteRequest(page.route, revision, this.meta.route, this.routeRevision)
    ) {
      return;
    }
    // A fresh `openSession` already returned and reconciled the latest snapshot
    // and cursor. Only a cached or joined session needs an immediate pull.
    if (!resolved.freshSnapshot) {
      await this.pullQueue.request();
    }
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.lifetime.abort();
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    this.stopWatchingRoute?.();
    this.stopWatchingRoute = null;
    if (this.reopenTimer !== null) clearTimeout(this.reopenTimer);
    this.closeStream();
  }

  private async initialize(): Promise<void> {
    await this.ensureSession();
    if (this.disposed) return;
    this.connectStream();
    this.schedulePoll();
    this.watchRoute();
  }
}

export function startAnnotationToolbar(
  pluginId: string,
  publish: (view: ToolbarView) => void,
): () => void {
  return new ToolbarController(pluginId, publish).start();
}

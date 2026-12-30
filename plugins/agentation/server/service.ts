import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

import type {
  Annotation,
  AnnotationRouting,
  AnnotationStatus,
  BbContext,
  Session,
  SessionStatus,
  SessionSummary,
  StoredAnnotation,
} from "../lib/afs.ts";
import { followsBbDeliveryDefault, threadSendMode, turnAssignmentPhase } from "../lib/delivery.ts";
import { renderAnnotation, renderAnnotationAssignment } from "../lib/markdown.ts";
import { projectIdFromRoute, threadIdFromRoute } from "../lib/route.ts";
import { threadDisplayTitle } from "../lib/staging-display.ts";
import {
  claimStagedAnnotations,
  completeDispatch,
  countStagedAnnotations,
  discardStagedAnnotations,
  failDispatch,
  getAnnotationRouting,
  listAnnotationRoutings,
  listStagedAnnotations,
  listStagedFailures,
  restageAnnotation as restageStoredAnnotation,
} from "../lib/staging.ts";
import {
  appendThreadMessage,
  clearSession,
  countByStatus,
  currentSeq,
  deleteAnnotations,
  getAnnotation,
  getSession,
  listAnnotations,
  listSessions,
  openSession,
  sessionCursor,
  setAnnotationStatus,
  saveAnnotation,
} from "../lib/store.ts";
import type { AgentationDb, ChangeBus } from "./sse.ts";

export const configSchema = z.object({
  toolbarEnabled: z.boolean(),
});

export type ToolbarConfig = z.infer<typeof configSchema>;

export const OPEN_STATUSES: AnnotationStatus[] = ["pending", "acknowledged"];

export interface SettingsReader {
  get(): Promise<{
    deliveryMode: string;
    defaultThread?: string;
    retentionDays: string;
    localServer: boolean;
  }>;
}

type PluginOrigin = Pick<BbContext, "pluginProvenance" | "pluginSource" | "pluginSourceHost">;

const TOOLBAR_KEY = "toolbar-enabled";

/** bb's name for the server's own machine, where `path:` plugin sources live. */
async function serverHostName(bb: BbPluginApi): Promise<string | null> {
  try {
    const { primaryHostId } = await bb.sdk.system.config();
    return primaryHostId ? (await bb.sdk.hosts.get({ hostId: primaryHostId })).name : null;
  } catch {
    return null;
  }
}

export interface AnnotationServiceDeps {
  bb: BbPluginApi;
  db: AgentationDb;
  bus: ChangeBus;
  settings: SettingsReader;
}

/**
 * Shared domain layer behind RPC, agent tools, CLI commands, and thread
 * mentions. Owns store reads/writes, toolbar config caching, plugin-origin
 * enrichment, and change-bus broadcasts so each operation is defined once.
 */
export class AnnotationService {
  private readonly bb: BbPluginApi;
  private readonly db: AgentationDb;
  private readonly bus: ChangeBus;
  private readonly settings: SettingsReader;
  private readonly deliveryTails = new Map<string, Promise<void>>();

  // Every open toolbar polls pullSession, so the flag is read from kv once and
  // kept here; this plugin is its only writer, through setToolbarEnabled.
  private toolbarEnabled: boolean | null = null;
  private toolbarLoad: Promise<boolean> | null = null;

  // Whether an annotated plugin ships with bb or was installed, and from where.
  // Read once and refreshed when an annotation names a plugin not yet listed.
  private pluginOrigins = new Map<string, PluginOrigin>();

  constructor({ bb, db, bus, settings }: AnnotationServiceDeps) {
    this.bb = bb;
    this.db = db;
    this.bus = bus;
    this.settings = settings;
  }

  // -------------------------------------------------------------------------
  // Config & counts
  // -------------------------------------------------------------------------

  async isToolbarEnabled(): Promise<boolean> {
    if (this.toolbarEnabled !== null) return this.toolbarEnabled;
    this.toolbarLoad ??= this.bb.storage.kv
      .get<boolean>(TOOLBAR_KEY)
      .then((stored) => {
        // A write that landed while kv was being read wins.
        this.toolbarEnabled ??= stored ?? true;
        return this.toolbarEnabled;
      })
      .finally(() => {
        this.toolbarLoad = null;
      });
    return this.toolbarLoad;
  }

  async setToolbarEnabled(enabled: boolean): Promise<void> {
    await this.bb.storage.kv.set(TOOLBAR_KEY, enabled);
    this.toolbarEnabled = enabled;
    this.bus.broadcast({ type: "config", sessionId: null });
  }

  async readConfig(): Promise<ToolbarConfig> {
    return { toolbarEnabled: await this.isToolbarEnabled() };
  }

  currentCursor(): number {
    return currentSeq(this.db);
  }

  getCounts(): ReturnType<typeof countByStatus> {
    return countByStatus(this.db);
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  getSession(sessionId: string): Session | null {
    return getSession(this.db, sessionId);
  }

  listSessions(status?: SessionStatus): SessionSummary[] {
    return listSessions(this.db, { status });
  }

  getAnnotation(annotationId: string): StoredAnnotation | null {
    return getAnnotation(this.db, annotationId);
  }

  listAnnotations(filter: Parameters<typeof listAnnotations>[1] = {}): StoredAnnotation[] {
    return listAnnotations(this.db, filter);
  }

  listPending(
    filter: {
      sessionId?: string;
      pluginId?: string;
      sinceSeq?: number;
    } = {},
  ): StoredAnnotation[] {
    return listAnnotations(this.db, {
      sessionId: filter.sessionId,
      statuses: OPEN_STATUSES,
      pluginId: filter.pluginId,
      sinceSeq: filter.sinceSeq,
    });
  }

  stagedFailures() {
    return listStagedFailures(this.db);
  }

  listStaged(): StoredAnnotation[] {
    return listStagedAnnotations(this.db);
  }

  getRouting(annotationId: string): AnnotationRouting | null {
    return getAnnotationRouting(this.db, annotationId);
  }

  listRoutings(annotationIds: string[]): Record<string, AnnotationRouting> {
    return listAnnotationRoutings(this.db, annotationIds);
  }

  // -------------------------------------------------------------------------
  // Toolbar sessions
  // -------------------------------------------------------------------------

  async openSession(input: {
    url: string;
    route: string;
    title: string | null;
    threadId: string | null;
    projectId: string | null;
  }): Promise<{
    session: Session;
    annotations: StoredAnnotation[];
    cursor: number;
    config: ToolbarConfig;
  }> {
    const session = openSession(this.db, {
      url: input.url,
      route: input.route,
      title: input.title,
      threadId: input.threadId ?? threadIdFromRoute(input.route),
      projectId: input.projectId ?? projectIdFromRoute(input.route),
    });
    return {
      session,
      annotations: listAnnotations(this.db, { sessionId: session.id, limit: null }),
      cursor: sessionCursor(this.db, session.id),
      config: await this.readConfig(),
    };
  }

  async pushAnnotations(input: {
    sessionId: string;
    upserts: Array<{ annotation: Annotation; bb: BbContext }>;
    deletedIds: string[];
    includeAnnotations?: boolean;
  }): Promise<{ cursor: number; annotations?: StoredAnnotation[] }> {
    // Look up plugin sources first so the session check and the writes below
    // stay in one synchronous step.
    await this.learnPluginOrigins(input.upserts.map((item) => item.bb.pluginId));
    // A long-lived bb window caches its session id. The nightly prune can
    // remove an empty session out from under it, and there is no foreign key
    // to stop the write — the annotations would land against a session that
    // no longer exists and disappear from the review panel. Fail instead, so
    // the client drops the stale id and opens a fresh session.
    if (!getSession(this.db, input.sessionId)) {
      throw new Error(`unknown session ${input.sessionId}`);
    }
    const created: string[] = [];
    for (const item of input.upserts) {
      const { annotation, inserted } = saveAnnotation(this.db, {
        sessionId: input.sessionId,
        annotation: item.annotation,
        bb: this.withPluginOrigin(item.bb),
      });
      if (inserted && OPEN_STATUSES.includes(annotation.status)) created.push(annotation.id);
    }
    if (input.deletedIds.length > 0) {
      deleteAnnotations(this.db, input.deletedIds);
    }
    if (created.length) {
      // Only first inserts qualify. Edits, sync retries and manual restaging never resend.
      try {
        const target = (await this.settings.get()).defaultThread?.trim();
        if (target) {
          const routings = this.listRoutings(created);
          const ids = created.filter((id) => routings[id]?.state === "staged");
          if (ids.length) {
            // The claim commits synchronously before the first await. Let the toolbar
            // save again while delivery finishes or restores the claim to staging.
            void this.sendStagedToThread(ids, target).catch((error) => {
              this.bb.log.warn(`Automatic delivery failed: ${String(error)}`);
            });
          }
        }
      } catch (error) {
        // The toolbar write succeeded even if delivery failed. Keep the staged copy.
        this.bb.log.warn(`Automatic delivery failed: ${String(error)}`);
      }
    }
    if (input.upserts.length > 0 || input.deletedIds.length > 0) {
      this.bus.broadcast({ type: "annotations", sessionId: input.sessionId });
    }
    const cursor = sessionCursor(this.db, input.sessionId);
    if (input.includeAnnotations === false) return { cursor };
    return {
      cursor,
      annotations: listAnnotations(this.db, { sessionId: input.sessionId, limit: null }),
    };
  }

  async pullSession(input: { sessionId: string; cursor: number }): Promise<{
    cursor: number;
    changed: boolean;
    annotations?: StoredAnnotation[];
    config: ToolbarConfig;
  }> {
    const cursor = sessionCursor(this.db, input.sessionId);
    const config = await this.readConfig();
    // Every open toolbar asks on each change and on its safety-net timer,
    // and most asks find nothing new. Those carry no list.
    if (cursor <= input.cursor) return { cursor, changed: false, config };
    return {
      cursor,
      changed: true,
      annotations: listAnnotations(this.db, { sessionId: input.sessionId, limit: null }),
      config,
    };
  }

  clearSession(sessionId: string): { cursor: number; removed: number } {
    const removed = clearSession(this.db, sessionId);
    this.bus.broadcast({ type: "annotations", sessionId });
    return { cursor: sessionCursor(this.db, sessionId), removed };
  }

  // -------------------------------------------------------------------------
  // Annotation mutations (mutation + broadcast defined once)
  // -------------------------------------------------------------------------

  setStatus(
    annotationId: string,
    status: AnnotationStatus,
    options: { by: "human" | "agent"; resolution?: string | null },
  ): StoredAnnotation | null {
    const annotation = setAnnotationStatus(this.db, {
      annotationId,
      status,
      by: options.by,
      resolution: options.resolution,
    });
    if (annotation) {
      this.bus.broadcast({ type: "annotations", sessionId: annotation.sessionId });
    }
    return annotation;
  }

  acknowledge(
    annotationId: string,
    options: { by: "human" | "agent"; note?: string | null },
  ): StoredAnnotation | null {
    return this.setStatus(annotationId, "acknowledged", {
      by: options.by,
      resolution: options.note,
    });
  }

  resolve(
    annotationId: string,
    options: { by: "human" | "agent"; summary?: string | null },
  ): StoredAnnotation | null {
    return this.setStatus(annotationId, "resolved", {
      by: options.by,
      resolution: options.summary ?? null,
    });
  }

  dismiss(
    annotationId: string,
    options: { by: "human" | "agent"; reason: string | null },
  ): StoredAnnotation | null {
    return this.setStatus(annotationId, "dismissed", {
      by: options.by,
      resolution: options.reason,
    });
  }

  reopen(
    annotationId: string,
    options: { by: "human" | "agent"; note?: string | null },
  ): StoredAnnotation | null {
    return this.setStatus(annotationId, "pending", {
      by: options.by,
      resolution: options.note,
    });
  }

  deleteAnnotation(annotationId: string): { deleted: boolean } {
    const existing = getAnnotation(this.db, annotationId);
    deleteAnnotations(this.db, [annotationId]);
    this.bus.broadcast({
      type: "annotations",
      sessionId: existing?.sessionId ?? null,
    });
    return { deleted: existing !== null };
  }

  reply(
    annotationId: string,
    options: { role: "human" | "agent"; content: string },
  ): StoredAnnotation | null {
    const annotation = appendThreadMessage(this.db, annotationId, options);
    if (annotation) {
      this.bus.broadcast({ type: "annotations", sessionId: annotation.sessionId });
    }
    return annotation;
  }

  async replyAsHuman(annotationId: string, message: string): Promise<StoredAnnotation | null> {
    const existing = getAnnotation(this.db, annotationId);
    if (!existing) return null;

    const routing = getAnnotationRouting(this.db, annotationId);
    if (routing?.state !== "assigned") {
      throw new Error("Stage and send this annotation to a thread before you reply.");
    }

    const context = renderAnnotation(existing);
    await this.bb.sdk.threads.send({
      threadId: routing.threadId,
      mode: "auto",
      input: [
        {
          type: "text",
          text: `# Agentation follow-up\n\n${context}\n\n## Human reply\n\n${message}`,
          mentions: [],
        },
      ],
    });

    return this.reply(annotationId, { role: "human", content: message });
  }

  // -------------------------------------------------------------------------
  // Staging & thread delivery
  // -------------------------------------------------------------------------

  discardStaged(annotationIds: string[]): {
    outcome: "discarded" | "stale";
    discardedIds: string[];
    remainingCount: number;
    message: string;
  } {
    const result = discardStagedAnnotations(this.db, annotationIds);
    const remainingCount = countStagedAnnotations(this.db);
    if (result.outcome === "stale") {
      return {
        outcome: "stale",
        discardedIds: [],
        remainingCount,
        message: "The staged annotations changed. Review the current batch and discard it again.",
      };
    }

    this.bus.broadcast({ type: "annotations", sessionId: null });

    const discardedIds = result.annotations.map((annotation) => annotation.id);
    return {
      outcome: "discarded",
      discardedIds,
      remainingCount,
      message: `Discarded ${discardedIds.length} annotation${discardedIds.length === 1 ? "" : "s"}.`,
    };
  }

  restage(annotationId: string): AnnotationRouting | null {
    const routing = restageStoredAnnotation(this.db, annotationId);
    if (routing) this.bus.broadcast({ type: "annotations", sessionId: null });
    return routing;
  }

  async sendStagedToThread(
    annotationIds: string[],
    threadId: string,
  ): Promise<{
    outcome: "sent" | "stale";
    sentIds: string[];
    remainingCount: number;
    message: string;
  }> {
    const claim = claimStagedAnnotations(this.db, { annotationIds, threadId });
    if (claim.outcome === "stale") {
      const remainingCount = countStagedAnnotations(this.db);
      return {
        outcome: "stale",
        sentIds: [],
        remainingCount,
        message: "The staged annotations changed. Review the current batch and send it again.",
      };
    }

    this.bus.broadcast({ type: "annotations", sessionId: null });

    // Claim immediately, but read the target's turn state only after its previous
    // send finishes. Otherwise two sends can both plan for the same idle turn.
    const previous = this.deliveryTails.get(threadId);
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.deliveryTails.set(threadId, current);
    try {
      if (previous) await previous;
      const instruction = renderAnnotationAssignment(
        claim.dispatch.annotations,
        listSessions(this.db, {}),
      );
      const values = await this.settings.get();
      const steerActiveThreadOnEnter = followsBbDeliveryDefault(values.deliveryMode)
        ? (await this.bb.sdk.system.config()).generalSettings.steerActiveThreadOnEnter
        : false;
      const thread = await this.bb.sdk.threads.get({ threadId });
      if (!thread || thread.deletedAt != null) throw new Error(`Thread ${threadId} is missing`);
      if (thread.archivedAt != null) throw new Error(`Thread ${threadId} is archived`);
      const mode = threadSendMode(values.deliveryMode, steerActiveThreadOnEnter);
      await this.bb.sdk.threads.send({
        threadId,
        mode,
        input: [{ type: "text", text: instruction, mentions: [] }],
      });

      completeDispatch(this.db, claim.dispatch.id, {
        reappearAfterTurn: turnAssignmentPhase(thread.status, mode),
      });
      this.bus.broadcast({ type: "routing", sessionId: null });
      this.bb.log.info(
        `assigned ${claim.dispatch.annotations.length} staged annotations to ${threadId}`,
      );

      return {
        outcome: "sent",
        sentIds: claim.dispatch.annotations.map((annotation) => annotation.id),
        remainingCount: countStagedAnnotations(this.db),
        message: `Sent ${claim.dispatch.annotations.length} annotation${claim.dispatch.annotations.length === 1 ? "" : "s"} to this thread.`,
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      failDispatch(this.db, claim.dispatch.id, detail);
      this.bus.broadcast({ type: "routing", sessionId: null });
      this.bb.log.warn(`delivery to ${threadId} failed: ${detail}`);
      throw error;
    } finally {
      release();
      if (this.deliveryTails.get(threadId) === current) this.deliveryTails.delete(threadId);
    }
  }

  // A mention assigns a staged annotation to the mentioning thread. One already
  // assigned stays with its thread, and the mentioning thread gets the context
  // only: bb resolves a mention again on a retry or a late queue drain, which
  // must not take it from the thread working on it. To move it, stage it again.
  async assignMentionToThread(annotationId: string, threadId: string): Promise<void> {
    const phase = await this.composerTurnPhase(threadId);
    const claim = claimStagedAnnotations(this.db, { annotationIds: [annotationId], threadId });
    if (claim.outcome === "stale") return;

    completeDispatch(this.db, claim.dispatch.id, { reappearAfterTurn: phase });
    this.bus.broadcast({ type: "annotations", sessionId: null });
    this.bb.log.info(`assigned mentioned annotation ${annotationId} to ${threadId}`);
  }

  async resolveThreadTitles(
    annotations: readonly StoredAnnotation[],
  ): Promise<Record<string, string>> {
    return this.resolveThreadTitlesById(
      annotations.flatMap((annotation) => (annotation.bb.threadId ? [annotation.bb.threadId] : [])),
    );
  }

  /** Display titles for threads; a thread bb cannot read is left out. */
  async resolveThreadTitlesById(ids: readonly string[]): Promise<Record<string, string>> {
    const threadIds = [...new Set(ids)];

    const entries = await Promise.all(
      threadIds.map(async (threadId) => {
        try {
          const thread = await this.bb.sdk.threads.get({ threadId });
          return [threadId, threadDisplayTitle(thread)] as const;
        } catch {
          return null;
        }
      }),
    );

    return Object.fromEntries(entries.filter((entry) => entry !== null));
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  private async composerTurnPhase(threadId: string): Promise<"awaiting-start" | "awaiting-finish"> {
    try {
      const [thread, config] = await Promise.all([
        this.bb.sdk.threads.get({ threadId }),
        this.bb.sdk.system.config(),
      ]);
      const mode = threadSendMode("Default", config.generalSettings.steerActiveThreadOnEnter);
      return turnAssignmentPhase(thread.status, mode);
    } catch (error) {
      this.bb.log.warn(
        `could not inspect ${threadId} before assigning an annotation mention: ${error instanceof Error ? error.message : String(error)}`,
      );
      return "awaiting-finish";
    }
  }

  private async learnPluginOrigins(pluginIds: Iterable<string | null>): Promise<void> {
    if ([...pluginIds].every((id) => id === null || this.pluginOrigins.has(id))) return;
    try {
      const { plugins } = await this.bb.sdk.plugins.list();
      const serverHost = await serverHostName(this.bb);
      this.pluginOrigins = new Map(
        plugins.map((plugin) => [
          plugin.id,
          {
            pluginProvenance: plugin.provenance,
            pluginSource: plugin.source,
            pluginSourceHost: plugin.source.startsWith("path:") ? serverHost : null,
          },
        ]),
      );
    } catch (error) {
      this.bb.log.warn(
        `could not read plugin sources: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** The client's context with the owning plugin's origin as bb reports it. */
  private withPluginOrigin(context: BbContext): BbContext {
    const {
      pluginProvenance: _provenance,
      pluginSource: _source,
      pluginSourceHost: _sourceHost,
      ...rest
    } = context;
    const origin = rest.pluginId ? this.pluginOrigins.get(rest.pluginId) : undefined;
    return origin ? { ...rest, ...origin } : rest;
  }
}

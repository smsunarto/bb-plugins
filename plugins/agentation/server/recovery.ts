import type { BbPluginApi } from "@get-bb/plugin-sdk";

import { threadTurnInProgress } from "../lib/delivery.ts";
import { renderAnnotationMentionContext } from "../lib/markdown.ts";
import {
  ANNOTATION_MENTION_PROVIDER,
  annotationMatchesMentionQuery,
  annotationMentionItemId,
  annotationMentionLabel,
  annotationSourceLabel,
  parseAnnotationMentionItemId,
  threadlessAnnotationMentionIds,
} from "../lib/staging-display.ts";
import {
  advanceTurnAssignments,
  claimStagedAnnotations,
  completeDispatch,
  readRecoverySnapshot,
  recoverInterruptedDispatches,
  recoverInterruptedTurnAssignments,
  restageThreadAssignments,
  restageTurnAssignments,
} from "../lib/staging.ts";
import type { AnnotationService } from "./service.ts";
import type { AgentationDb, ChangeBus } from "./sse.ts";

/** Thread lookups recovery runs at once at startup. */
const RECOVERY_CONCURRENCY = 8;

/** Whether a failed `bb.sdk.threads.get` says the thread no longer exists. */
function isThreadNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  return (
    ("code" in error && error.code === "thread_not_found") ||
    ("status" in error && error.status === 404)
  );
}

/** Whether a turn end on `threadId` has anything to re-stage; a cheap indexed read. */
function hasTurnAssignments(
  db: AgentationDb,
  threadId: string,
  includeAwaitingStart: boolean,
): boolean {
  const phaseClause = includeAwaitingStart ? "" : "AND phase = 'awaiting-finish'";
  return (
    db
      .prepare(
        `SELECT 1 FROM annotation_turn_assignments WHERE thread_id = ? ${phaseClause} LIMIT 1`,
      )
      // better-sqlite3 returns undefined for no row; bun:sqlite returns null.
      .get(threadId) != null
  );
}

// A bb restart interrupts every running turn and, with
// resumeThreadsAfterRestart on, starts it again moments later. The resumed
// turn is still working on its annotations, so they stay assigned until it
// ends. Unreadable state falls back to re-staging, which never loses one.
async function resumesAfterRestart(bb: BbPluginApi, threadId: string): Promise<boolean> {
  try {
    const [[latest], config] = await Promise.all([
      bb.sdk.threads.events.list({
        threadId,
        order: "desc",
        limit: "1",
        types: ["turn/started", "turn/completed", "system/thread/interrupted"],
      }),
      bb.sdk.system.config(),
    ]);
    const resumes =
      config.generalSettings.resumeThreadsAfterRestart ??
      ("resumeThreadsAfterRestart" in config.experiments &&
        config.experiments.resumeThreadsAfterRestart === true);
    return (
      resumes &&
      latest?.type === "system/thread/interrupted" &&
      latest.data.reason === "host-daemon-restarted"
    );
  } catch {
    return false;
  }
}

function publishRestagedAfterTurn(
  bb: BbPluginApi,
  db: AgentationDb,
  bus: ChangeBus,
  threadId: string,
  includeAwaitingStart = false,
): void {
  const count = restageTurnAssignments(db, threadId, { includeAwaitingStart });
  if (count === 0) return;
  bus.broadcast({ type: "routing", sessionId: null });
  bb.log.info(
    `re-staged ${count} annotation${count === 1 ? "" : "s"} the agent never acknowledged after ${threadId} finished`,
  );
}

async function restageAfterTurn(
  bb: BbPluginApi,
  db: AgentationDb,
  bus: ChangeBus,
  threadId: string,
  includeAwaitingStart: boolean,
): Promise<void> {
  // Most turns end on threads holding no annotations; skip the bb reads then.
  if (bus.isDisposed() || !hasTurnAssignments(db, threadId, includeAwaitingStart)) return;
  if (await resumesAfterRestart(bb, threadId)) {
    bb.log.info(`kept annotations assigned to ${threadId} while bb resumes its interrupted turn`);
    return;
  }
  if (bus.isDisposed()) return;
  publishRestagedAfterTurn(bb, db, bus, threadId, includeAwaitingStart);
}

// Turn assignments outlive a stop (restart, reload, plugin safe mode), but
// the thread events in between were missed. Keep those whose thread is still
// mid-turn; for any other thread, re-stage the pending annotations and keep
// the acknowledged ones. A thread deleted meanwhile gives back everything
// assigned to it. This runs after the handlers above are registered, so a
// turn that ends meanwhile is re-staged by its own event.
async function recoverTurnAssignments(
  bb: BbPluginApi,
  db: AgentationDb,
  bus: ChangeBus,
): Promise<void> {
  const snapshot = readRecoverySnapshot(db);
  if (snapshot.threadIds.length === 0) return;
  const statuses: Array<{ threadId: string; active: boolean; missing: boolean }> = [];
  // Bounded: acknowledged annotations keep old threads in this list.
  for (let start = 0; start < snapshot.threadIds.length; start += RECOVERY_CONCURRENCY) {
    const batch = snapshot.threadIds.slice(start, start + RECOVERY_CONCURRENCY);
    statuses.push(
      ...(await Promise.all(
        batch.map(async (threadId) => {
          try {
            const { status } = await bb.sdk.threads.get({ threadId });
            return { threadId, active: threadTurnInProgress(status), missing: false };
          } catch (error) {
            return { threadId, active: false, missing: isThreadNotFound(error) };
          }
        }),
      )),
    );
    if (bus.isDisposed()) return;
  }
  const active = new Set(
    statuses.filter((status) => status.active).map((status) => status.threadId),
  );
  const missing = new Set(
    statuses.filter((status) => status.missing).map((status) => status.threadId),
  );
  const result = recoverInterruptedTurnAssignments(db, snapshot, { active, missing });
  if (result.restaged > 0 || result.orphaned > 0) {
    bus.broadcast({ type: "annotations", sessionId: null });
  }
  if (result.restaged > 0) {
    bb.log.warn(
      `re-staged ${result.restaged} unacknowledged annotation${result.restaged === 1 ? "" : "s"} whose turn ended while Agentation was stopped`,
    );
  }
  if (result.orphaned > 0) {
    bb.log.warn(
      `re-staged ${result.orphaned} annotation${result.orphaned === 1 ? "" : "s"} assigned to threads deleted while Agentation was stopped`,
    );
  }
  if (result.keptThreads > 0) {
    bb.log.info(
      `kept turn assignments for ${result.keptThreads} still-active thread${result.keptThreads === 1 ? "" : "s"}`,
    );
  }
}

function registerMentionProvider(bb: BbPluginApi, service: AnnotationService): void {
  bb.ui.registerMentionProvider({
    id: ANNOTATION_MENTION_PROVIDER,
    label: "Annotations",
    async search({ query, threadId }) {
      const annotations = service
        .listAnnotations({ limit: null })
        .filter((annotation) => annotationMatchesMentionQuery(annotation, query))
        .slice(0, 25);
      const threadTitles = await service.resolveThreadTitles(annotations);

      return annotations.map((annotation) => ({
        id: annotationMentionItemId(annotation.id, threadId),
        title: annotationMentionLabel(
          annotation,
          annotationSourceLabel(annotation.bb, threadTitles),
        ),
        subtitle: `${annotation.element} · ${annotation.bb.routeLabel ?? annotation.bb.route}`,
        icon: "ChatFeedback",
      }));
    },
    async resolve(itemId) {
      const { annotationId, threadId } = parseAnnotationMentionItemId(itemId);
      const annotation = service.getAnnotation(annotationId);
      if (!annotation) throw new Error(`Annotation ${annotationId} no longer exists.`);
      if (threadId) await service.assignMentionToThread(annotationId, threadId);
      // A pill in a new-thread draft has no thread yet: a staged annotation is
      // assigned to the thread its message creates (message.dispatch below).
      const routing = service.getRouting(annotationId);
      const assignedHere = threadId
        ? routing?.state === "assigned" && routing.threadId === threadId
        : routing?.state === "staged";
      return {
        context: renderAnnotationMentionContext(
          annotation,
          service.getSession(annotation.sessionId),
          {
            assignedHere,
          },
        ),
      };
    },
  });
}

// A pill from the new-thread composer names no thread, so `resolve` cannot
// assign it. The thread exists by the time its first message is dispatched;
// assign those annotations there. A start on a running thread queues behind
// its turn, so it re-stages after the next turn, as a queued send does.
// Only staged annotations are claimed, so a re-run of this pass (a drain,
// restart, or retry of the same or an older message) finds nothing left and
// cannot take an annotation back from the thread now holding it. Assignment
// is bookkeeping and a throwing hook fails the send, so errors are logged and
// the send proceeds.
function registerDispatchHook(bb: BbPluginApi, db: AgentationDb, bus: ChangeBus): void {
  bb.experimental_hooks.on("message.dispatch", ({ thread, input, attempt }) => {
    try {
      const phase =
        attempt === "start-turn" && thread.status === "active"
          ? "awaiting-start"
          : "awaiting-finish";
      let assigned = 0;
      for (const annotationId of threadlessAnnotationMentionIds(input.blocks, bb.pluginId)) {
        const claim = claimStagedAnnotations(db, {
          annotationIds: [annotationId],
          threadId: thread.id,
        });
        if (claim.outcome === "stale") continue;
        completeDispatch(db, claim.dispatch.id, { reappearAfterTurn: phase });
        assigned += 1;
      }
      if (assigned > 0) {
        bus.broadcast({ type: "annotations", sessionId: null });
        bb.log.info(
          `assigned ${assigned} mentioned annotation${assigned === 1 ? "" : "s"} to ${thread.id}`,
        );
      }
    } catch (error) {
      bb.log.warn(
        `could not assign mentioned annotations to ${thread.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return { action: "proceed" };
  });
}

function registerThreadEvents(bb: BbPluginApi, db: AgentationDb, bus: ChangeBus): void {
  bb.events.on("thread.active", ({ thread }) => {
    advanceTurnAssignments(db, thread.id);
  });
  bb.events.on("thread.idle", ({ thread }) => restageAfterTurn(bb, db, bus, thread.id, false));
  bb.events.on("thread.failed", ({ thread }) => restageAfterTurn(bb, db, bus, thread.id, true));
  // A deleted thread leaves no agent to finish what it acknowledged, so
  // everything assigned to it returns to staging.
  bb.events.on("thread.deleted", ({ thread }) => {
    const count = restageThreadAssignments(db, thread.id);
    if (count === 0) return;
    bus.broadcast({ type: "annotations", sessionId: null });
    bb.log.info(
      `re-staged ${count} annotation${count === 1 ? "" : "s"} assigned to deleted thread ${thread.id}`,
    );
  });
}

export function registerThreadLifecycle(
  bb: BbPluginApi,
  db: AgentationDb,
  bus: ChangeBus,
  service: AnnotationService,
): void {
  const recoveredDispatches = recoverInterruptedDispatches(db);
  if (recoveredDispatches > 0) {
    bb.log.warn(`re-staged ${recoveredDispatches} annotations interrupted during delivery`);
  }

  registerMentionProvider(bb, service);
  registerDispatchHook(bb, db, bus);
  registerThreadEvents(bb, db, bus);

  recoverTurnAssignments(bb, db, bus).catch((error: unknown) => {
    bb.log.warn(
      `could not recover turn assignments: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
}

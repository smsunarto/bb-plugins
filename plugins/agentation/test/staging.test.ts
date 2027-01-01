import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import Database from "better-sqlite3";

import type { Annotation, BbContext } from "../lib/afs.ts";
import {
  claimStagedAnnotations,
  completeDispatch,
  discardStagedAnnotations,
  getAnnotationRouting,
  listStagedAnnotations,
  recoverInterruptedTurnAssignments,
  restageAnnotation,
  restageThreadAssignments,
  readRecoverySnapshot,
  restageTurnAssignments,
} from "../lib/staging.ts";
import {
  getAnnotation,
  migrations,
  openSession,
  setAnnotationStatus,
  upsertAnnotation,
} from "../lib/store.ts";

const ROUTING_MIGRATION_START = 7;

function freshDb(): Database.Database {
  const db = new Database(":memory:");
  for (const statement of migrations) db.exec(statement);
  return db;
}

function turnAssignmentThreadIds(db: Database.Database): string[] {
  const rows = db
    .prepare(`SELECT DISTINCT thread_id FROM annotation_turn_assignments ORDER BY thread_id`)
    .all() as Array<{ thread_id: string }>;
  return rows.map((row) => row.thread_id);
}

/** Recovery as the server runs it, with the given thread states; returns how many moved. */
function recover(
  db: Database.Database,
  threads: { active?: string[]; missing?: string[] } = {},
): number {
  const result = recoverInterruptedTurnAssignments(db, readRecoverySnapshot(db), {
    active: new Set(threads.active),
    missing: new Set(threads.missing),
  });
  return result.restaged + result.orphaned;
}

function seed(db: Database.Database, id = "ann_1") {
  const session = openSession(db, {
    url: "http://localhost/threads/thr_source",
    route: "/threads/thr_source",
    title: "bb",
    threadId: "thr_source",
    projectId: null,
  });
  const context: BbContext = {
    route: session.route,
    pluginId: null,
    surface: null,
    surfaceId: null,
    threadId: session.threadId,
    projectId: session.projectId,
    routeLabel: "thread thr_source",
  };
  const annotation: Annotation = {
    id,
    comment: `Feedback ${id}`,
    elementPath: "body > main > button",
    timestamp: Date.now(),
    x: 10,
    y: 20,
    element: "button",
  };

  return upsertAnnotation(db, {
    sessionId: session.id,
    annotation,
    bb: context,
  });
}

test("a stale discard changes nothing after one requested annotation is claimed", () => {
  const db = freshDb();
  seed(db, "ann_1");
  seed(db, "ann_2");
  const claim = claimStagedAnnotations(db, {
    annotationIds: ["ann_1"],
    threadId: "thr_target",
  });
  assert.equal(claim.outcome, "claimed");

  assert.deepEqual(discardStagedAnnotations(db, ["ann_1", "ann_2"]), {
    outcome: "stale",
  });
  assert.notEqual(getAnnotation(db, "ann_1"), null);
  assert.notEqual(getAnnotation(db, "ann_2"), null);
  assert.equal(getAnnotationRouting(db, "ann_1")?.state, "sending");
  assert.equal(getAnnotationRouting(db, "ann_2")?.state, "staged");
});

test("a send claim is stale after the requested annotation is discarded", () => {
  const db = freshDb();
  seed(db);

  assert.equal(discardStagedAnnotations(db, ["ann_1"]).outcome, "discarded");
  assert.deepEqual(
    claimStagedAnnotations(db, {
      annotationIds: ["ann_1"],
      threadId: "thr_target",
    }),
    { outcome: "stale" },
  );
  assert.equal(getAnnotation(db, "ann_1")?.status, "dismissed");
});

test("an empty or duplicate discard snapshot is stale", () => {
  const db = freshDb();
  seed(db);

  assert.deepEqual(discardStagedAnnotations(db, []), { outcome: "stale" });
  assert.deepEqual(discardStagedAnnotations(db, ["ann_1", "ann_1"]), {
    outcome: "stale",
  });
  assert.deepEqual(discardStagedAnnotations(db, ["ann_1", "ann_missing"]), {
    outcome: "stale",
  });
  assert.equal(getAnnotation(db, "ann_1")?.status, "pending");
});

test("the routing migration stages existing open annotations", () => {
  const db = new Database(":memory:");
  for (const statement of migrations.slice(0, ROUTING_MIGRATION_START)) {
    db.exec(statement);
  }
  seed(db);

  for (const statement of migrations.slice(ROUTING_MIGRATION_START)) {
    db.exec(statement);
  }

  assert.equal(getAnnotationRouting(db, "ann_1")?.state, "staged");
});

test("an assigned routing row that lost its thread is rejected when read", () => {
  const db = freshDb();
  seed(db);

  const claim = claimStagedAnnotations(db, {
    annotationIds: ["ann_1"],
    threadId: "thr_target",
  });
  if (claim.outcome !== "claimed") assert.fail("expected a claimed dispatch");
  completeDispatch(db, claim.dispatch.id);

  db.prepare(`UPDATE annotation_routing SET assigned_thread_id = NULL WHERE annotation_id = ?`).run(
    "ann_1",
  );
  assert.throws(() => getAnnotationRouting(db, "ann_1"));
});

function assignTogether(
  db: Database.Database,
  threadId: string,
  phase: "awaiting-start" | "awaiting-finish",
) {
  seed(db, "ann_pending");
  seed(db, "ann_acked");
  const claim = claimStagedAnnotations(db, {
    annotationIds: ["ann_pending", "ann_acked"],
    threadId,
  });
  if (claim.outcome !== "claimed") assert.fail("expected a claimed dispatch");
  completeDispatch(db, claim.dispatch.id, { reappearAfterTurn: phase });
  setAnnotationStatus(db, { annotationId: "ann_acked", status: "acknowledged", by: "agent" });
}

function assertAcknowledgedStaysAssigned(db: Database.Database, threadId: string) {
  assert.deepEqual(
    listStagedAnnotations(db).map((annotation) => annotation.id),
    ["ann_pending"],
  );
  const kept = getAnnotationRouting(db, "ann_acked");
  assert.equal(kept?.state, "assigned");
  assert.equal(kept?.state === "assigned" ? kept.threadId : null, threadId);
  assert.deepEqual(turnAssignmentThreadIds(db), []);
}

test("restart recovery keeps acknowledged annotations assigned", () => {
  const db = freshDb();
  assignTogether(db, "thr_target", "awaiting-finish");

  assert.equal(recover(db), 1);
  assertAcknowledgedStaysAssigned(db, "thr_target");
});

function send(
  db: Database.Database,
  threadId: string,
  phase: "awaiting-start" | "awaiting-finish",
) {
  const claim = claimStagedAnnotations(db, { annotationIds: ["ann_1"], threadId });
  if (claim.outcome !== "claimed") return claim;
  completeDispatch(db, claim.dispatch.id, { reappearAfterTurn: phase });
  return claim;
}

function acknowledge(db: Database.Database, annotationId = "ann_1") {
  setAnnotationStatus(db, { annotationId, status: "acknowledged", by: "agent" });
}

function assignedThread(db: Database.Database, annotationId = "ann_1") {
  const routing = getAnnotationRouting(db, annotationId);
  return routing?.state === "assigned" ? routing.threadId : routing?.state;
}

test("a thread deleted after its turn gives back its acknowledged annotations", () => {
  const db = freshDb();
  seed(db);
  send(db, "thr_gone", "awaiting-finish");
  acknowledge(db);
  assert.equal(restageTurnAssignments(db, "thr_gone"), 0);
  assert.equal(assignedThread(db), "thr_gone");

  assert.equal(restageThreadAssignments(db, "thr_gone"), 1);
  assert.equal(assignedThread(db), "staged");
});

test("staging again drops the first thread's turn, so its end cannot take the annotation back", () => {
  const db = freshDb();
  seed(db);
  send(db, "thr_A", "awaiting-finish");
  assert.equal(restageAnnotation(db, "ann_1")?.state, "staged");
  assert.deepEqual(turnAssignmentThreadIds(db), []);

  // Delivered elsewhere with no turn of its own.
  const claim = claimStagedAnnotations(db, { annotationIds: ["ann_1"], threadId: "thr_C" });
  if (claim.outcome !== "claimed") assert.fail("expected a claimed dispatch");
  completeDispatch(db, claim.dispatch.id);
  assert.equal(restageTurnAssignments(db, "thr_A"), 0);
  assert.equal(assignedThread(db), "thr_C");
});

test("recovery leaves a new dispatch to the same thread in the same millisecond", () => {
  const db = freshDb();
  seed(db);
  send(db, "thr_T", "awaiting-finish");
  const snapshot = readRecoverySnapshot(db);

  // While recovery looks thr_T up, its turn ends and the annotation is sent
  // there again: same annotation and thread, a newer turn.
  assert.equal(restageTurnAssignments(db, "thr_T"), 1);
  send(db, "thr_T", "awaiting-finish");
  db.prepare("UPDATE annotation_turn_assignments SET updated_at = ?").run(
    snapshot.assignments[0]!.updatedAt,
  );

  const result = recoverInterruptedTurnAssignments(db, snapshot);
  assert.deepEqual(result, { restaged: 0, orphaned: 0, keptThreads: 0 });
  const missing = recoverInterruptedTurnAssignments(db, snapshot, { missing: new Set(["thr_T"]) });
  assert.equal(missing.orphaned, 0);
  assert.equal(assignedThread(db), "thr_T");
  assert.deepEqual(turnAssignmentThreadIds(db), ["thr_T"]);
});

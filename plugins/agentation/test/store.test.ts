import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import Database from "better-sqlite3";

import type { Annotation, BbContext } from "../lib/afs.ts";
import { makeAnnotation as annotation } from "./fixtures.ts";
import {
  appendThreadMessage,
  clearSession,
  countByStatus,
  deleteAnnotations,
  getAnnotation,
  listAnnotations,
  listSessions,
  migrations,
  openSession,
  pruneClosed,
  sessionCursor,
  setAnnotationStatus,
  upsertAnnotation,
} from "../lib/store.ts";

function freshDb(): Database.Database {
  const db = new Database(":memory:");
  for (const statement of migrations) db.exec(statement);
  return db;
}

function bbContext(overrides: Partial<BbContext> = {}): BbContext {
  return {
    route: "/threads/thr_abc",
    pluginId: null,
    surface: null,
    surfaceId: null,
    threadId: "thr_abc",
    projectId: null,
    routeLabel: "thread thr_abc",
    ...overrides,
  };
}

function seed(db: Database.Database) {
  const session = openSession(db, {
    url: "http://localhost:5173/threads/thr_abc",
    route: "/threads/thr_abc",
    title: "bb",
    threadId: "thr_abc",
    projectId: null,
  });
  const stored = upsertAnnotation(db, {
    sessionId: session.id,
    annotation: annotation(),
    bb: bbContext(),
  });
  return { session, stored };
}

test("a second visit to the same route joins the existing session", () => {
  const db = freshDb();
  const first = openSession(db, {
    url: "http://localhost/threads/thr_abc",
    route: "/threads/thr_abc",
    title: "bb",
    threadId: "thr_abc",
    projectId: null,
  });
  const second = openSession(db, {
    url: "http://localhost/threads/thr_abc?pane=1",
    route: "/threads/thr_abc",
    title: "bb",
    threadId: "thr_abc",
    projectId: null,
  });

  assert.equal(second.id, first.id);
  assert.equal(listSessions(db, {}).length, 1);
});

test("a different route gets its own session", () => {
  const db = freshDb();
  openSession(db, {
    url: "http://localhost/",
    route: "/",
    title: "bb",
    threadId: null,
    projectId: null,
  });
  openSession(db, {
    url: "http://localhost/plugins/github/issues",
    route: "/plugins/github/issues",
    title: "bb",
    threadId: null,
    projectId: null,
  });

  assert.equal(listSessions(db, {}).length, 2);
});

test("an annotation keeps the surface it was captured on across edits", () => {
  const db = freshDb();
  const session = openSession(db, {
    url: "http://localhost/plugins/github/issues",
    route: "/plugins/github/issues",
    title: "bb",
    threadId: null,
    projectId: null,
  });

  upsertAnnotation(db, {
    sessionId: session.id,
    annotation: annotation(),
    bb: bbContext({
      route: "/plugins/github/issues",
      pluginId: "github",
      surface: "navPanel",
      surfaceId: "issues",
      threadId: null,
    }),
  });

  // An edit arrives from the comment box, where the last click was elsewhere.
  const edited = upsertAnnotation(db, {
    sessionId: session.id,
    annotation: annotation({ comment: "Now says the wrong count" }),
    bb: bbContext({ pluginId: null, surface: null, surfaceId: null }),
  });

  assert.equal(edited.comment, "Now says the wrong count");
  assert.equal(edited.bb.pluginId, "github");
  assert.equal(edited.bb.surface, "navPanel");
  assert.equal(edited.bb.surfaceId, "issues");
});

test("an edit never rewinds a status the agent already advanced", () => {
  const db = freshDb();
  const { session, stored } = seed(db);

  setAnnotationStatus(db, {
    annotationId: stored.id,
    status: "acknowledged",
    by: "agent",
  });

  const edited = upsertAnnotation(db, {
    sessionId: session.id,
    annotation: annotation({ comment: "clarified", status: "pending" }),
    bb: bbContext(),
  });

  assert.equal(edited.status, "acknowledged");
});

test("an edit keeps the reply thread", () => {
  const db = freshDb();
  const { session, stored } = seed(db);

  appendThreadMessage(db, stored.id, {
    role: "agent",
    content: "24px or 16px?",
  });
  const edited = upsertAnnotation(db, {
    sessionId: session.id,
    annotation: annotation({ comment: "16px" }),
    bb: bbContext(),
  });

  assert.equal(edited.thread.length, 1);
  assert.equal(edited.thread[0]?.role, "agent");
});

test("resolving records who closed it and when", () => {
  const db = freshDb();
  const { stored } = seed(db);

  const resolved = setAnnotationStatus(db, {
    annotationId: stored.id,
    status: "resolved",
    by: "agent",
    resolution: "clamped the label width",
  });

  assert.equal(resolved?.status, "resolved");
  assert.equal(resolved?.resolvedBy, "agent");
  assert.ok(resolved?.resolvedAt);
  assert.equal(resolved?.resolution, "clamped the label width");
});

test("reopening clears the resolution timestamps", () => {
  const db = freshDb();
  const { stored } = seed(db);

  setAnnotationStatus(db, {
    annotationId: stored.id,
    status: "resolved",
    by: "agent",
  });
  const reopened = setAnnotationStatus(db, {
    annotationId: stored.id,
    status: "pending",
    by: "human",
  });

  assert.equal(reopened?.status, "pending");
  assert.equal(reopened?.resolvedAt, undefined);
  assert.equal(reopened?.resolvedBy, undefined);
});

test("status changes move the session cursor so clients notice", () => {
  const db = freshDb();
  const { session, stored } = seed(db);
  const before = sessionCursor(db, session.id);

  setAnnotationStatus(db, {
    annotationId: stored.id,
    status: "resolved",
    by: "agent",
  });

  assert.ok(sessionCursor(db, session.id) > before);
});

test("a delete moves the cursor even though its row is gone, and reports exact row counts", () => {
  const db = freshDb();
  const { session, stored } = seed(db);
  for (const id of ["ann_2", "ann_3", "ann_4"]) {
    upsertAnnotation(db, {
      sessionId: session.id,
      annotation: { ...stored, id },
      bb: stored.bb,
    });
  }
  const before = sessionCursor(db, session.id);

  assert.equal(deleteAnnotations(db, ["ann_missing"]), 0);
  assert.equal(deleteAnnotations(db, [stored.id]), 1);
  assert.equal(deleteAnnotations(db, ["ann_2", "ann_2"]), 1);
  assert.equal(deleteAnnotations(db, ["ann_3", "ann_missing", "ann_4"]), 2);

  assert.equal(getAnnotation(db, stored.id), null);
  assert.ok(sessionCursor(db, session.id) > before);
});

test("clearing a session empties it, reports exact count, and moves the cursor", () => {
  const db = freshDb();
  const { session, stored } = seed(db);
  for (const id of ["ann_5", "ann_6"]) {
    upsertAnnotation(db, {
      sessionId: session.id,
      annotation: { ...stored, id },
      bb: stored.bb,
    });
  }
  const before = sessionCursor(db, session.id);

  assert.equal(clearSession(db, session.id), 3);
  assert.equal(clearSession(db, session.id), 0);

  assert.equal(listAnnotations(db, { sessionId: session.id }).length, 0);
  assert.ok(sessionCursor(db, session.id) > before);
});

test("annotations filter by status, plugin, and cursor", () => {
  const db = freshDb();
  const session = openSession(db, {
    url: "http://localhost/",
    route: "/",
    title: "bb",
    threadId: null,
    projectId: null,
  });

  upsertAnnotation(db, {
    sessionId: session.id,
    annotation: annotation({ id: "ann_shell" }),
    bb: bbContext({ route: "/", pluginId: null }),
  });
  const pluginAnnotation = upsertAnnotation(db, {
    sessionId: session.id,
    annotation: annotation({ id: "ann_plugin" }),
    bb: bbContext({ route: "/", pluginId: "dotfiles" }),
  });
  setAnnotationStatus(db, {
    annotationId: "ann_shell",
    status: "resolved",
    by: "agent",
  });

  assert.deepEqual(
    listAnnotations(db, { statuses: ["pending"] }).map((item) => item.id),
    ["ann_plugin"],
  );
  assert.deepEqual(
    listAnnotations(db, { pluginId: "dotfiles" }).map((item) => item.id),
    ["ann_plugin"],
  );
  assert.deepEqual(
    listAnnotations(db, { sinceSeq: pluginAnnotation.seq }).map((item) => item.id),
    ["ann_shell"],
  );
});

test("toolbar session snapshots can read beyond the review cap", () => {
  const db = freshDb();
  const session = openSession(db, {
    url: "http://localhost/",
    route: "/",
    title: "bb",
    threadId: null,
    projectId: null,
  });

  db.transaction(() => {
    for (let index = 0; index < 501; index += 1) {
      upsertAnnotation(db, {
        sessionId: session.id,
        annotation: annotation({ id: `ann_${index}` }),
        bb: bbContext({ route: "/" }),
      });
    }
  })();

  assert.equal(listAnnotations(db, { sessionId: session.id }).length, 500);
  assert.equal(listAnnotations(db, { sessionId: session.id, limit: null }).length, 501);
});

test("counts report every status", () => {
  const db = freshDb();
  const { stored } = seed(db);
  setAnnotationStatus(db, {
    annotationId: stored.id,
    status: "dismissed",
    by: "agent",
    resolution: "by design",
  });

  const counts = countByStatus(db);
  assert.equal(counts.total, 1);
  assert.equal(counts.dismissed, 1);
  assert.equal(counts.pending, 0);
});

test("pruning drops only closed annotations past the retention window", () => {
  const db = freshDb();
  const { stored } = seed(db);
  setAnnotationStatus(db, {
    annotationId: stored.id,
    status: "resolved",
    by: "agent",
  });

  assert.equal(pruneClosed(db, 7), 0, "a fresh resolve stays");

  db.prepare(`UPDATE annotations SET updated_at = ? WHERE id = ?`).run(
    "2020-01-01T00:00:00.000Z",
    stored.id,
  );
  assert.equal(pruneClosed(db, 7), 1);
  assert.equal(countByStatus(db).total, 0);
});

test("unknown fields from a newer toolbar survive a round trip", () => {
  const db = freshDb();
  const session = openSession(db, {
    url: "http://localhost/",
    route: "/",
    title: "bb",
    threadId: null,
    projectId: null,
  });

  upsertAnnotation(db, {
    sessionId: session.id,
    annotation: annotation({ futureField: "keep me" } as Partial<Annotation>),
    bb: bbContext(),
  });

  const [read] = listAnnotations(db, { sessionId: session.id });
  assert.equal((read as Record<string, unknown>).futureField, "keep me");
});

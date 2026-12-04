// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/ops.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
import { describe, expect, it } from "vitest";
import { applyOp, Draft, isOverdue, isSolo, type DSession, type DTask, type Op } from "./ops";
import { keptSubtasks } from "./quickAdd";
import type { TaskFields } from "./types";

const T = (id: string, o: Partial<TaskFields> = {}): DTask => ({
  _id: id,
  num: 1,
  title: id,
  notes: "",
  status: "todo",
  priority: 0,
  tags: [],
  length: 60,
  link: "",
  checklist: [],
  createdAt: 0,
  updatedAt: 0,
  ...o,
});
const S = (id: string, o: Partial<DSession> = {}): DSession => ({
  _id: id,
  day: "2026-10-09",
  start: 600,
  end: 660,
  title: "",
  ...o,
});
const env = { now: 1 };

describe("overdue", () => {
  const today = "2026-10-09",
    now = 14 * 60 + 36;
  it("is todo or in progress whose session has ended", () => {
    expect(isOverdue({ status: "todo" }, { day: today, end: 14 * 60 }, today, now)).toBe(false);
    expect(isOverdue({ status: "progress" }, { day: "2026-10-08", end: 23 * 60 }, today, now)).toBe(
      true,
    );
    expect(isOverdue({ status: "todo" }, { day: today, end: 15 * 60 + 30 }, today, now)).toBe(
      false,
    );
    expect(isOverdue({ status: "todo" }, { day: "2026-10-12", end: 600 }, today, now)).toBe(false);
  });
  it("is todo or in progress whose day has passed", () => {
    expect(isOverdue({ status: "todo", day: "2026-10-08" }, undefined, today, now)).toBe(true);
    expect(isOverdue({ status: "todo", day: today }, undefined, today, now)).toBe(false);
    expect(isOverdue({ status: "todo" }, undefined, today, now)).toBe(false);
  });
  it("never applies to in review, backlog, done or canceled", () => {
    for (const status of ["review", "blocked", "backlog", "done", "canceled"] as const) {
      expect(isOverdue({ status }, { day: "2026-10-01", end: 600 }, today, now)).toBe(false);
      expect(isOverdue({ status, day: "2026-10-01" }, undefined, today, now)).toBe(false);
    }
  });
});

describe("status", () => {
  it("clears priority when a task is done, and leaves it otherwise", () => {
    const d = new Draft([T("a", { priority: 1 }), T("b", { priority: 2 })], []);
    applyOp(d, { kind: "setStatus", ids: ["a"], status: "done" }, env);
    applyOp(d, { kind: "setStatus", ids: ["b"], status: "blocked" }, env);
    expect(d.task("a")).toMatchObject({ status: "done", priority: 0 });
    expect(d.task("b")).toMatchObject({ status: "blocked", priority: 2 });
  });
});

describe("solo sessions", () => {
  it("are untitled with exactly one task", () => {
    const d = new Draft(
      [
        T("a", { sessionId: "s" }),
        T("b", { sessionId: "t" }),
        T("c", { sessionId: "t" }),
        T("x", { sessionId: "u", status: "canceled" }),
        T("y", { sessionId: "u" }),
      ],
      [S("s"), S("t"), S("u"), S("n", { title: "Named" })],
    );
    expect(isSolo(d, d.session("s")!)).toBe(true);
    expect(isSolo(d, d.session("t")!)).toBe(false);
    expect(isSolo(d, d.session("u")!)).toBe(true); // canceled tasks don't count
    d.task("a")!.sessionId = "n";
    expect(isSolo(d, d.session("n")!)).toBe(false); // titled
  });

  it("move with their task when it is rescheduled", () => {
    const d = new Draft(
      [T("a", { sessionId: "s", length: 45 })],
      [S("s", { start: 600, end: 645 })],
    );
    applyOp(d, { kind: "schedule", id: "a", day: "2026-10-12", time: 840 }, env);
    expect(d.sessions.size).toBe(1);
    expect(d.session("s")).toMatchObject({ day: "2026-10-12", start: 840, end: 885 });
    expect(d.task("a")!.sessionId).toBe("s");
  });

  it("take their length from the task, and give it back when resized", () => {
    const d = new Draft([T("a", { sessionId: "s" })], [S("s")]);
    applyOp(d, { kind: "setLength", id: "a", length: 90 }, env);
    expect(d.session("s")!.end).toBe(690);
    applyOp(d, { kind: "moveSession", id: "s", day: "2026-10-09", start: 600, end: 720 }, env);
    expect(d.task("a")!.length).toBe(120);
  });

  it("keep the task length when only moved", () => {
    const d = new Draft([T("a", { sessionId: "s", length: 30 })], [S("s", { end: 690 })]);
    applyOp(d, { kind: "moveSession", id: "s", day: "2026-10-10", start: 700, end: 790 }, env);
    expect(d.task("a")!.length).toBe(30);
  });

  it("rename their task from the session popover", () => {
    const d = new Draft(
      [T("a", { sessionId: "s" }), T("b", { sessionId: "t" }), T("c", { sessionId: "t" })],
      [S("s"), S("t")],
    );
    applyOp(d, { kind: "renameSession", id: "s", title: "Renamed task" }, env);
    applyOp(d, { kind: "renameSession", id: "t", title: "Pairing" }, env);
    expect(d.task("a")!.title).toBe("Renamed task");
    expect(d.session("s")!.title).toBe("");
    expect(d.session("t")!.title).toBe("Pairing");
  });
});

describe("attach and detach", () => {
  it("scheduling out of a shared session gives the task its own block", () => {
    const d = new Draft(
      [T("a", { sessionId: "n" }), T("b", { sessionId: "n" })],
      [S("n", { title: "Brand session" })],
    );
    applyOp(d, { kind: "schedule", id: "a", day: "2026-10-12", time: 600 }, env);
    expect(d.sessions.size).toBe(2);
    const own = d.session(d.task("a")!.sessionId)!;
    expect(own).toMatchObject({ title: "", day: "2026-10-12", start: 600, end: 660 });
    expect(d.task("a")!.day).toBeUndefined();
  });

  it("detaching the last task from an untitled session deletes the session", () => {
    const d = new Draft([T("a", { sessionId: "s" })], [S("s")]);
    applyOp(d, { kind: "detach", id: "a" }, env);
    expect(d.session("s")).toBeUndefined();
    expect(d.task("a")!.sessionId).toBeUndefined();
  });

  it("keeps titled sessions and sessions with other tasks", () => {
    const d = new Draft(
      [T("a", { sessionId: "n" }), T("b", { sessionId: "s" }), T("c", { sessionId: "s" })],
      [S("n", { title: "Docs session" }), S("s")],
    );
    applyOp(d, { kind: "detach", id: "a" }, env);
    applyOp(d, { kind: "detach", id: "b" }, env);
    expect(d.session("n")).toBeDefined();
    expect(d.session("s")).toBeDefined();
  });

  it("attaching moves the task, cleans up its old untitled session, and makes backlog todo", () => {
    const d = new Draft(
      [T("a", { sessionId: "s", status: "backlog" }), T("b", { day: "2026-10-09" })],
      [S("s"), S("n", { title: "Brand session" })],
    );
    applyOp(d, { kind: "attach", id: "a", sessionId: "n" }, env);
    applyOp(d, { kind: "attach", id: "b", sessionId: "n" }, env);
    expect(d.session("s")).toBeUndefined();
    expect(d.task("a")).toMatchObject({ sessionId: "n", status: "todo" });
    expect(d.task("b")).toMatchObject({ sessionId: "n", day: undefined });
  });

  it('dropping on the All day row and "Remove from calendar" clean up too', () => {
    const d = new Draft([T("a", { sessionId: "s" }), T("b", { sessionId: "t" })], [S("s"), S("t")]);
    applyOp(d, { kind: "setDay", id: "a", day: "2026-10-12" }, env);
    applyOp(d, { kind: "unschedule", id: "b" }, env);
    expect(d.sessions.size).toBe(0);
    expect(d.task("a")!.day).toBe("2026-10-12");
    expect(d.task("b")!.day).toBeUndefined();
  });

  it("deleting a task or canceling it removes its untitled session", () => {
    const d = new Draft([T("a", { sessionId: "s" }), T("b", { sessionId: "t" })], [S("s"), S("t")]);
    applyOp(d, { kind: "deleteTask", id: "a" }, env);
    applyOp(d, { kind: "setStatus", ids: ["b"], status: "canceled" }, env);
    expect(d.sessions.size).toBe(0);
    expect(d.tasks.has("a")).toBe(false);
    expect(d.task("b")!.sessionId).toBeUndefined();
  });

  it("deleting a session leaves its tasks unscheduled", () => {
    const d = new Draft(
      [T("a", { sessionId: "n" }), T("b", { sessionId: "n" })],
      [S("n", { title: "Docs session" })],
    );
    applyOp(d, { kind: "deleteSession", id: "n" }, env);
    expect(d.sessions.size).toBe(0);
    expect(d.task("a")!.sessionId).toBeUndefined();
    expect(d.task("b")!.sessionId).toBeUndefined();
  });

  it("quick add with a time creates the task in its own block", () => {
    const d = new Draft();
    const r = applyOp(
      d,
      {
        kind: "createTask",
        task: {
          title: "Reply",
          status: "todo",
          priority: 0,
          tags: ["social"],
          length: 30,
          notes: "",
          link: "",
        },
        day: "2026-10-10",
        time: 960,
      },
      { now: 5, num: 27 },
    );
    const t = d.task(r.taskId)!;
    expect(t).toMatchObject({ num: 27, title: "Reply", createdAt: 5 });
    expect(d.session(t.sessionId)).toMatchObject({
      day: "2026-10-10",
      start: 960,
      end: 990,
      title: "",
    });
  });

  it("records a Claude-written draft on the new task, and nothing otherwise", () => {
    const d = new Draft(),
      base = {
        title: "Reply",
        status: "todo" as const,
        priority: 0,
        tags: [],
        length: 30,
        notes: "",
        link: "",
      };
    const ai = applyOp(d, { kind: "createTask", task: { ...base, aiDraft: "claude" } }, env);
    const plain = applyOp(d, { kind: "createTask", task: base }, env);
    expect(d.task(ai.taskId)!.aiDraft).toBe("claude");
    expect(d.task(plain.taskId)).not.toHaveProperty("aiDraft");
    expect(d.task(plain.taskId)!.checklist).toEqual([]);
    expect(d.changes(2).map((c) => (c.table === "tasks" ? c.after?.aiDraft : null))).toEqual([
      "claude",
      undefined,
    ]);
  });

  it("creates a task with the subtasks kept from a draft", () => {
    const d = new Draft(),
      base = {
        title: "Plan launch",
        status: "todo" as const,
        priority: 0,
        tags: [],
        length: 60,
        notes: "",
        link: "",
      };
    const kept = keptSubtasks([
      { text: " Write brief ", on: true },
      { text: "Book shoot", on: false },
      { text: "  ", on: true },
    ]);
    // Each kept subtask has an id of its own from the start, which the new task keeps.
    expect(kept).toEqual([
      { id: expect.stringMatching(/^s_[0-9a-f]{16}$/), text: "Write brief", done: false },
    ]);
    const r = applyOp(d, { kind: "createTask", task: { ...base, checklist: kept } }, env);
    expect(d.task(r.taskId)!.checklist).toEqual(kept);
  });
});

describe("Draft.changes", () => {
  it("reports what an op created, updated and deleted", () => {
    const d = new Draft([T("a", { sessionId: "s" }), T("b")], [S("s")]);
    applyOp(d, { kind: "attach", id: "b", sessionId: "s" }, env);
    applyOp(d, { kind: "schedule", id: "a", day: "2026-10-09", time: 900 }, env);
    applyOp(d, { kind: "setStatus", ids: ["b"], status: "done" }, { now: 42 });
    const ch = d.changes(99);
    const summary = ch
      .map((c) => `${c.table}:${c.before ? (c.after ? "update" : "delete") : "insert"}`)
      .sort();
    expect(summary).toEqual(["sessions:insert", "tasks:update", "tasks:update"]);
    const b = ch.find((c) => c.id === "b")!;
    expect(b.after).toMatchObject({ status: "done", completedAt: 42, updatedAt: 99 });
    expect(b.before).toMatchObject({ status: "todo" });
  });

  it("sets a task owner and clears it", () => {
    const d = new Draft([T("a")], [S("s")]);
    const leo = { id: "U9", name: "Leo", avatar: "https://a/leo.png" };
    applyOp(d, { kind: "updateTask", id: "a", patch: { owner: leo } }, env);
    expect(d.changes(1)[0]!.after).toMatchObject({ owner: leo });
    applyOp(d, { kind: "updateTask", id: "a", patch: { owner: null } }, env);
    expect(d.changes(2)).toEqual([]);
  });

  it("reports nothing when nothing changed", () => {
    const d = new Draft([T("a")], [S("s")]);
    applyOp(d, { kind: "updateTask", id: "a", patch: { title: "a" } }, env);
    expect(d.changes(1)).toEqual([]);
  });
});

describe("Draft copy-on-write", () => {
  const frozen = <T extends object>(x: T): T => {
    for (const v of Object.values(x)) if (v && typeof v === "object") frozen(v as object);
    return Object.freeze(x);
  };
  const given = () => ({
    tasks: [
      T("a", { sessionId: "s" }),
      T("b", { sessionId: "n", tags: ["docs"] }),
      T("c", { sessionId: "n", checklist: [{ text: "Review", done: false }] }),
      T("x", { sessionId: "n", status: "canceled" }),
      T("d", { day: "2026-10-09" }),
    ].map(frozen),
    sessions: [S("s"), S("n", { title: "Docs session" }), S("u", { draft: true })].map(frozen),
  });
  const ops: Op[] = [
    {
      kind: "updateTask",
      id: "c",
      patch: {
        title: "Ship notes",
        tags: ["brand"],
        checklist: [{ text: "Review", done: true }],
        owner: { id: "U1", name: "Mara Quinn" },
      },
    },
    { kind: "setStatus", ids: ["a", "b"], status: "done" },
    { kind: "setStatus", ids: ["a"], status: "canceled" },
    { kind: "setPriority", ids: ["d"], priority: 2 },
    { kind: "setLength", id: "a", length: 90 },
    { kind: "schedule", id: "a", day: "2026-10-12", time: 840 },
    { kind: "schedule", id: "b", day: "2026-10-12", time: 600 },
    { kind: "schedule", id: "d", day: "2026-10-12", time: null },
    { kind: "unschedule", id: "a" },
    { kind: "setDay", id: "b", day: "2026-10-13" },
    { kind: "attach", id: "a", sessionId: "n" },
    { kind: "detach", id: "c" },
    { kind: "deleteTask", id: "a" },
    {
      kind: "createTask",
      task: {
        title: "Reply to Ada Example",
        status: "backlog",
        priority: 0,
        tags: [],
        length: 30,
        notes: "",
        link: "https://example.com",
      },
      sessionId: "s",
    },
    { kind: "keepSession", id: "u" },
    { kind: "updateSession", id: "n", title: "Brand session", tag: "brand", unmirrored: true },
    { kind: "renameSession", id: "s", title: "Renamed" },
    { kind: "renameSession", id: "n", title: "Renamed session" },
    { kind: "toggleSessionTag", id: "s", tag: "docs" },
    { kind: "toggleSessionTag", id: "n", tag: "docs" },
    { kind: "moveSession", id: "s", day: "2026-10-10", start: 600, end: 720 },
    { kind: "moveSession", id: "n", day: "2026-10-10", start: 600, end: 720 },
    { kind: "deleteSession", id: "n" },
    { kind: "deleteSession", id: "s" },
  ];

  it.each(ops.map((op) => [op.kind, op] as const))(
    "never mutates the documents it was given (%s)",
    (_, op) => {
      const { tasks, sessions } = given(),
        before = JSON.stringify({ tasks, sessions });
      const d = new Draft(tasks, sessions);
      applyOp(d, op, env);
      expect(JSON.stringify({ tasks, sessions })).toBe(before);
      expect(d.changes(2).length).toBeGreaterThan(0);
    },
  );

  it("gives back the same object for every document an op did not change", () => {
    const { tasks, sessions } = given();
    const d = new Draft(tasks, sessions);
    applyOp(d, { kind: "setLength", id: "a", length: 90 }, env);
    const cur = d.current();
    expect(cur.tasks.filter((t, i) => t !== tasks[i]).map((t) => t._id)).toEqual(["a"]);
    expect(cur.sessions.filter((s, i) => s !== sessions[i]).map((s) => s._id)).toEqual(["s"]);
    expect(cur.tasks[0]).toMatchObject({ length: 90 });
    expect(cur.sessions[0]).toMatchObject({ end: 690 });
  });

  it("gives back the original when an op only read a document", () => {
    const { tasks, sessions } = given();
    const d = new Draft(tasks, sessions);
    expect(isSolo(d, d.session("n")!)).toBe(false);
    applyOp(d, { kind: "updateTask", id: "b", patch: { title: "b" } }, env);
    const cur = d.current();
    cur.tasks.forEach((t, i) => expect(t).toBe(tasks[i]));
    cur.sessions.forEach((s, i) => expect(s).toBe(sessions[i]));
    expect(d.changes(2)).toEqual([]);
  });
});

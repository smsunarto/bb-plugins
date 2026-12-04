// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/ops.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// The rules every change goes through. Convex mutations run them against the documents they
// touch, and the renderer runs the same code against its local snapshot as an optimistic update.
import type { ChecklistItem, SessionFields, Status, TaskFields, TaskOwner } from "./types";

export type DTask = TaskFields & { _id: string };
export type DSession = SessionFields & { _id: string };

export type Change =
  | { table: "tasks"; id: string; before: TaskFields | null; after: TaskFields | null }
  | { table: "sessions"; id: string; before: SessionFields | null; after: SessionFields | null };

const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

function fieldsOf<T extends { _id: string }>(doc: T): Omit<T, "_id" | "_creationTime"> {
  const { _id, _creationTime, ...rest } = doc as T & { _creationTime?: number };
  void _id;
  void _creationTime;
  return copy(rest);
}

function sameFields(a: object, b: object, ignore: string[] = []): boolean {
  const ra = a as Record<string, unknown>,
    rb = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(ra), ...Object.keys(rb)]);
  for (const k of keys) {
    if (k === "_id" || k === "_creationTime" || ignore.includes(k)) continue;
    if (JSON.stringify(ra[k]) !== JSON.stringify(rb[k])) return false;
  }
  return true;
}

export const isTempId = (id: string): boolean => id.startsWith("new_");

/**
 * A working copy of some tasks and sessions that records what changed. It is copy-on-write: the documents it is
 * given are never mutated, and task(), session(), sessionOf() and tasksIn() hand out the draft's own copy, made on
 * first access. Read `tasks` and `sessions` only to look; an entry there may still be the caller's object.
 */
export class Draft {
  readonly tasks = new Map<string, DTask>();
  readonly sessions = new Map<string, DSession>();
  private readonly base = {
    tasks: new Map<string, DTask>(),
    sessions: new Map<string, DSession>(),
  };
  private readonly own = new WeakSet<DTask | DSession>();
  private seq = 0;

  constructor(tasks: readonly DTask[] = [], sessions: readonly DSession[] = []) {
    for (const s of sessions) this.addSession(s);
    for (const t of tasks) this.addTask(t);
  }

  addTask(t: DTask): void {
    if (this.base.tasks.has(t._id)) return;
    this.base.tasks.set(t._id, t);
    this.tasks.set(t._id, t);
  }

  addSession(s: DSession): void {
    if (this.base.sessions.has(s._id)) return;
    this.base.sessions.set(s._id, s);
    this.sessions.set(s._id, s);
  }

  private writable<T extends DTask | DSession>(
    docs: Map<string, T>,
    id: string | undefined,
  ): T | undefined {
    const x = id ? docs.get(id) : undefined;
    if (!x || this.own.has(x)) return x;
    const c = copy(x);
    this.own.add(c);
    docs.set(c._id, c);
    return c;
  }

  task(id: string | undefined): DTask | undefined {
    return this.writable(this.tasks, id);
  }

  session(id: string | undefined): DSession | undefined {
    return this.writable(this.sessions, id);
  }

  sessionOf(t: DTask): DSession | undefined {
    return this.session(t.sessionId);
  }

  /** Tasks shown in a session: everything tagged in except canceled ones. */
  tasksIn(sessionId: string): DTask[] {
    const ids: string[] = [];
    for (const t of this.tasks.values())
      if (t.sessionId === sessionId && t.status !== "canceled") ids.push(t._id);
    return ids.map((id) => this.task(id)!);
  }

  /** Every task tagged into a session, canceled ones included. */
  allIn(sessionId: string): DTask[] {
    const ids: string[] = [];
    for (const t of this.tasks.values()) if (t.sessionId === sessionId) ids.push(t._id);
    return ids.map((id) => this.task(id)!);
  }

  /** Workspace: a new task takes the id its create named, so the page and the server agree on it from the start. */
  newTask(fields: TaskFields, id?: string): DTask {
    const t: DTask = { ...copy(fields), _id: id ?? `new_task_${++this.seq}` };
    this.own.add(t);
    this.tasks.set(t._id, t);
    return t;
  }

  newSession(fields: SessionFields): DSession {
    const s: DSession = { ...copy(fields), _id: `new_session_${++this.seq}` };
    this.own.add(s);
    this.sessions.set(s._id, s);
    return s;
  }

  removeTask(id: string): void {
    this.tasks.delete(id);
  }

  removeSession(id: string): void {
    this.sessions.delete(id);
  }

  /** The current tasks and sessions, where each one no op changed is the object the draft was given. */
  current(): { tasks: DTask[]; sessions: DSession[] } {
    const settle = <T extends DTask | DSession>(docs: Map<string, T>, base: Map<string, T>): T[] =>
      [...docs.values()].map((x) => {
        const b = base.get(x._id);
        return b && b !== x && sameFields(b, x) ? b : x;
      });
    return {
      tasks: settle(this.tasks, this.base.tasks),
      sessions: settle(this.sessions, this.base.sessions),
    };
  }

  /** Every created, updated and deleted document. Updated tasks get `updatedAt = now`. */
  changes(now: number): Change[] {
    const out: Change[] = [];
    for (const [id, b] of this.base.sessions) {
      const a = this.sessions.get(id);
      if (a === b) continue;
      if (!a) out.push({ table: "sessions", id, before: fieldsOf(b), after: null });
      else if (!sameFields(b, a))
        out.push({ table: "sessions", id, before: fieldsOf(b), after: fieldsOf(a) });
    }
    for (const [id, a] of this.sessions)
      if (!this.base.sessions.has(id))
        out.push({ table: "sessions", id, before: null, after: fieldsOf(a) });
    for (const [id, b] of this.base.tasks) {
      const a = this.tasks.get(id);
      if (a === b) continue;
      if (!a) out.push({ table: "tasks", id, before: fieldsOf(b), after: null });
      else if (!sameFields(b, a, ["updatedAt"]))
        out.push({
          table: "tasks",
          id,
          before: fieldsOf(b),
          after: { ...fieldsOf(a), updatedAt: now },
        });
    }
    for (const [id, a] of this.tasks)
      if (!this.base.tasks.has(id))
        out.push({ table: "tasks", id, before: null, after: fieldsOf(a) });
    return out;
  }
}

/* ---------- rules (ported from the mockup) ---------- */

/** A session with no title and exactly one task stands for that task. */
export const isSolo = (d: Draft, s: DSession): boolean => !s.title && d.tasksIn(s._id).length === 1;

/** Take a task out of its session. An untitled session left with no tasks is deleted. */
export function detach(d: Draft, t: DTask): void {
  const s = d.sessionOf(t);
  t.sessionId = undefined;
  if (s && !s.title && d.tasksIn(s._id).length === 0) d.removeSession(s._id);
}

/** Give a task a day (time null) or its own block. A solo session just moves. */
export function scheduleTask(
  d: Draft,
  t: DTask,
  day: string,
  time: number | null,
  len?: number | null,
): void {
  if (len) t.length = len;
  if (time == null) {
    detach(d, t);
    t.day = day;
    return;
  }
  const L = t.length || 60,
    old = d.sessionOf(t);
  if (old && isSolo(d, old)) {
    old.day = day;
    old.start = time;
    old.end = Math.min(1440, time + L);
    return;
  }
  detach(d, t);
  const nb = d.newSession({ day, start: time, end: Math.min(1440, time + L), title: "" });
  t.sessionId = nb._id;
  t.day = undefined;
}

/** Tag a task into a session. Backlog tasks become todo; an untitled session left empty goes. */
export function attach(d: Draft, t: DTask, s: DSession): void {
  const old = d.sessionOf(t);
  t.sessionId = s._id;
  t.day = undefined;
  if (t.status === "backlog") t.status = "todo";
  if (old && old._id !== s._id && !old.title && d.tasksIn(old._id).length === 0)
    d.removeSession(old._id);
}

export function setStatus(d: Draft, t: DTask, status: Status, now: number): void {
  if (status === "done" && t.status !== "done") t.completedAt = now;
  // Finished work has no priority left.
  if (status === "done") t.priority = 0;
  if (status !== "done") t.completedAt = undefined;
  t.status = status;
  // Canceled tasks leave the calendar.
  if (status === "canceled" && t.sessionId) detach(d, t);
}

/** A task's length is its solo session's length. */
export function setLength(d: Draft, t: DTask, len: number): void {
  t.length = len;
  const s = d.sessionOf(t);
  if (s && isSolo(d, s)) s.end = Math.min(1440, s.start + len);
}

/** Move or resize a session. Resizing a solo session sets its task's length. */
export function moveSession(d: Draft, s: DSession, day: string, start: number, end: number): void {
  const resized = end - start !== s.end - s.start;
  s.day = day;
  s.start = start;
  s.end = end;
  if (resized && isSolo(d, s)) d.tasksIn(s._id)[0].length = end - start;
}

/** Delete a session. Its tasks become unscheduled. */
export function deleteSession(d: Draft, s: DSession): void {
  for (const t of d.allIn(s._id)) t.sessionId = undefined;
  d.removeSession(s._id);
}

/** The session popover's tag dots: a solo session without its own tag recolors its task. */
export function toggleSessionTag(d: Draft, s: DSession, tag: string): void {
  if (isSolo(d, s) && !s.tag) {
    const t = d.tasksIn(s._id)[0];
    t.tags = t.tags[0] === tag ? t.tags.slice(1) : [tag, ...t.tags.filter((x) => x !== tag)];
  } else s.tag = s.tag === tag ? undefined : tag;
}

/** Overdue: todo or in progress, and its session's day or its own day is before today. Today is never overdue, even after the session ends. In review is never overdue. */
export function isOverdue(
  t: Pick<TaskFields, "status" | "day">,
  session: Pick<SessionFields, "day" | "end"> | undefined,
  today: string,
  _nowMinutes: number,
): boolean {
  if (t.status !== "todo" && t.status !== "progress") return false;
  if (session) return session.day < today;
  return !!t.day && t.day < today;
}

/* ---------- operations ---------- */

export interface NewTask {
  title: string;
  status: Status;
  priority: number;
  tags: string[];
  length: number;
  notes: string;
  link: string;
  project?: string;
  owner?: TaskOwner;
  aiDraft?: "claude";
  checklist?: ChecklistItem[];
}

/** A new subtask id: random, with no ":" (row keys and kept-text slots split on it). */
export function newSubtaskId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(8));
  return "s_" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * `list` with an id on every subtask, and no id twice. A subtask without one (a page from before ids wrote the whole
 * list, an undo put back a copy kept before them) takes the id of a subtask of `prev` that no other subtask names: one
 * alike in every field, else one with the same text, else a new id. A second subtask naming an id already taken (an
 * older page's duplicate) gets a new one. Answers `list` itself when every subtask already has its own id.
 */
export function withSubtaskIds(
  list: readonly ChecklistItem[],
  prev: readonly ChecklistItem[] = [],
): ChecklistItem[] {
  const named = new Set(list.flatMap((x) => (x.id ? [x.id] : []))),
    used = new Set<string>();
  let changed = false;
  const out = list.map((x) => {
    if (x.id && !used.has(x.id)) {
      used.add(x.id);
      return x;
    }
    changed = true;
    const free = (p: ChecklistItem) => !!p.id && !used.has(p.id) && !named.has(p.id);
    // The same subtask as it was, every field alike; else one with the same text.
    const same = (
      prev.find(
        (p) =>
          free(p) &&
          JSON.stringify({ ...p, id: undefined }) === JSON.stringify({ ...x, id: undefined }),
      ) ?? prev.find((p) => free(p) && p.text === x.text)
    )?.id;
    let id = same ?? newSubtaskId();
    while (used.has(id) || (!same && named.has(id))) id = newSubtaskId();
    used.add(id);
    return { ...x, id };
  });
  return changed ? out : (list as ChecklistItem[]);
}

/** Fields a subtask write sets; null clears an optional one. */
export type SubtaskSet = Partial<{
  text: string;
  done: boolean;
  date: string | null;
  status: Status | null;
  owner: TaskOwner | null;
}>;
/**
 * One subtask write (TaskPatch `subtasks`), naming its subtask by id: set fields of it, remove it, duplicate it (`copy`
 * is the new subtask's id; it goes right after), or move it to just before subtask `before` (null: to the end); or add
 * a subtask, with its own id, at the end. It lands on that subtask wherever it is now, or not at all (editedSubtasks).
 */
export type SubtaskEdit =
  | { add: ChecklistItem & { id: string } }
  | { id: string; set: SubtaskSet }
  | { id: string; remove: true }
  | { id: string; copy: string }
  | { id: string; move: true; before: string | null };

const withSet = (x: ChecklistItem, set: SubtaskSet): ChecklistItem => {
  const next = { ...x } as Record<string, unknown>;
  for (const [k, v] of Object.entries(set)) {
    if (v === undefined) continue;
    if (v === null) delete next[k];
    else next[k] = v;
  }
  return next as unknown as ChecklistItem;
};

/**
 * The subtasks after `edits`, or null when an edit can't land as made: it names a subtask that isn't there (deleted,
 * or never stored), two edits name the same one, a new subtask's id is taken, or a move's `before` is gone. Then none
 * of them applies. A move goes alone.
 */
export function editedSubtasks(
  list: readonly ChecklistItem[],
  edits: readonly SubtaskEdit[],
): ChecklistItem[] | null {
  const at = new Map<string, number>();
  list.forEach((x, i) => x.id && !at.has(x.id) && at.set(x.id, i));
  const named = edits.flatMap((e) => ("add" in e ? [] : [e.id]));
  if (named.some((id) => !at.has(id)) || new Set(named).size !== named.length) return null;
  const made = edits.flatMap((e) => ("add" in e ? [e.add.id] : "copy" in e ? [e.copy] : []));
  if (made.some((id) => !id || at.has(id)) || new Set(made).size !== made.length) return null;
  const move = edits.find((e): e is Extract<SubtaskEdit, { move: true }> => "move" in e);
  if (move) {
    if (edits.length !== 1 || move.before === move.id) return null;
    if (move.before !== null && !at.has(move.before)) return null;
    return movedSubtask(
      list,
      at.get(move.id)!,
      move.before === null ? list.length : at.get(move.before)!,
    );
  }
  const slots = list.map((x): ChecklistItem[] => [x]);
  for (const e of edits) {
    if ("add" in e) continue;
    const i = at.get(e.id)!;
    if ("set" in e) slots[i] = [withSet(list[i]!, e.set)];
    else if ("remove" in e) slots[i] = [];
    else if ("copy" in e) slots[i] = [list[i]!, { ...list[i]!, id: e.copy, done: false }];
  }
  return [...slots.flat(), ...edits.flatMap((e) => ("add" in e ? [e.add] : []))];
}

/** The write that turns subtask `it` into `next` (null removes it): only the fields that differ. */
export function subtaskEdit(it: ChecklistItem, next: ChecklistItem | null): SubtaskEdit {
  const id = it.id ?? "";
  if (!next) return { id, remove: true };
  const set: Record<string, unknown> = {};
  for (const k of ["text", "done", "date", "status", "owner"] as const)
    if (JSON.stringify(it[k]) !== JSON.stringify(next[k])) set[k] = next[k] ?? null;
  return { id, set: set as SubtaskSet };
}

/** The subtasks with the one at `from` moved to slot `to` (0 is first, `length` is last), counted before the move. */
export function movedSubtask<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list],
    [item] = next.splice(from, 1);
  next.splice(to > from ? to - 1 : to, 0, item!);
  return next;
}

export type TaskPatch = Partial<{
  title: string;
  notes: string;
  priority: number;
  tags: string[];
  due: string | null;
  link: string;
  /** The whole list, as pages before BBP-291 and new tasks write it; a page's subtask writes go as `subtasks`. */
  checklist: ChecklistItem[];
  subtasks: SubtaskEdit[];
  rank: number;
  project: string | null;
  owner: TaskOwner | null;
}>;

export type Op =
  | {
      kind: "createTask";
      task: NewTask;
      sessionId?: string;
      day?: string;
      time?: number;
      /** Workspace: the new task's id, chosen by the page (newTaskId). */
      id?: string;
    }
  | {
      kind: "updateTask";
      id: string;
      patch: TaskPatch;
      /** Workspace: the values a typed field may replace; the server refuses the edit when the task holds another. */
      from?: Partial<Record<"title" | "notes", string[]>>;
    }
  | { kind: "setStatus"; ids: string[]; status: Status }
  | { kind: "setPriority"; ids: string[]; priority: number }
  | { kind: "setLength"; id: string; length: number }
  | { kind: "schedule"; id: string; day: string; time: number | null; length?: number }
  | { kind: "unschedule"; id: string }
  | { kind: "setDay"; id: string; day: string }
  | { kind: "attach"; id: string; sessionId: string }
  | { kind: "detach"; id: string }
  | { kind: "deleteTask"; id: string }
  | {
      kind: "createSession";
      day: string;
      start: number;
      end: number;
      title?: string;
      draft?: boolean;
    }
  | { kind: "keepSession"; id: string }
  | { kind: "updateSession"; id: string; title?: string; tag?: string | null; unmirrored?: boolean }
  | { kind: "renameSession"; id: string; title: string }
  | { kind: "toggleSessionTag"; id: string; tag: string }
  | { kind: "moveSession"; id: string; day: string; start: number; end: number }
  | { kind: "deleteSession"; id: string };

export interface OpEnv {
  now: number;
  /** The number for a new task (createTask only). */
  num?: number;
}

export interface OpResult {
  taskId?: string;
  sessionId?: string;
}

/** Documents an op reads. Loading a task also loads its session and that session's tasks. */
export function opDeps(op: Op): { tasks: string[]; sessions: string[] } {
  switch (op.kind) {
    case "createTask":
      return { tasks: [], sessions: op.sessionId ? [op.sessionId] : [] };
    case "setStatus":
    case "setPriority":
      return { tasks: op.ids, sessions: [] };
    case "attach":
      return { tasks: [op.id], sessions: [op.sessionId] };
    case "createSession":
      return { tasks: [], sessions: [] };
    case "keepSession":
    case "updateSession":
    case "renameSession":
    case "toggleSessionTag":
    case "moveSession":
    case "deleteSession":
      return { tasks: [], sessions: [op.id] };
    default:
      return { tasks: [op.id], sessions: [] };
  }
}

export function applyOp(d: Draft, op: Op, env: OpEnv): OpResult {
  const { now } = env;
  if (op.kind === "createTask") {
    const t = d.newTask(
      {
        num: env.num ?? 0,
        title: op.task.title,
        notes: op.task.notes,
        status: op.task.status,
        priority: op.task.priority,
        tags: op.task.tags,
        length: op.task.length,
        project: op.task.project,
        owner: op.task.owner,
        link: op.task.link,
        aiDraft: op.task.aiDraft,
        checklist: withSubtaskIds(op.task.checklist ?? []),
        createdAt: now,
        updatedAt: now,
        completedAt: op.task.status === "done" ? now : undefined,
      },
      op.id,
    );
    const s = d.session(op.sessionId);
    if (s) attach(d, t, s);
    else if (op.day && op.time != null) scheduleTask(d, t, op.day, op.time);
    else if (op.day) t.day = op.day;
    return { taskId: t._id };
  }
  if (op.kind === "createSession") {
    const s = d.newSession({
      day: op.day,
      start: op.start,
      end: op.end,
      title: op.title?.trim().slice(0, 200) ?? "",
      draft: op.draft || undefined,
    });
    return { sessionId: s._id };
  }
  if (op.kind === "setStatus" || op.kind === "setPriority") {
    for (const id of op.ids) {
      const t = d.task(id);
      if (!t) continue;
      if (op.kind === "setStatus") setStatus(d, t, op.status, now);
      else t.priority = op.priority;
    }
    return {};
  }
  if (
    op.kind === "keepSession" ||
    op.kind === "updateSession" ||
    op.kind === "renameSession" ||
    op.kind === "toggleSessionTag" ||
    op.kind === "moveSession" ||
    op.kind === "deleteSession"
  ) {
    const s = d.session(op.id);
    if (!s) return {};
    switch (op.kind) {
      case "keepSession":
        s.draft = undefined;
        break;
      case "updateSession":
        if (op.title !== undefined) s.title = op.title;
        if (op.tag !== undefined) s.tag = op.tag ?? undefined;
        if (op.unmirrored !== undefined) s.unmirrored = op.unmirrored || undefined;
        break;
      case "renameSession": {
        const ts = d.tasksIn(s._id);
        if (!s.title && ts.length === 1) ts[0].title = op.title;
        else s.title = op.title;
        break;
      }
      case "toggleSessionTag":
        toggleSessionTag(d, s, op.tag);
        break;
      case "moveSession":
        moveSession(d, s, op.day, op.start, op.end);
        break;
      case "deleteSession":
        deleteSession(d, s);
        break;
    }
    return {};
  }
  const t = d.task(op.id);
  if (!t) return {};
  switch (op.kind) {
    case "updateTask": {
      const p = op.patch;
      // A subtask write that finds its subtask gone does nothing here; the server refuses it (runOps).
      const edited = p.subtasks && editedSubtasks(t.checklist, p.subtasks);
      const dates: (string | undefined)[] = [
        ...(p.checklist ?? []).map((x) => x.date),
        ...(p.subtasks ?? []).map((e) =>
          "add" in e ? e.add.date : "set" in e ? (e.set.date ?? undefined) : undefined,
        ),
      ];
      for (const date of dates) {
        if (date === undefined) continue;
        const parsed = new Date(`${date}T00:00:00Z`);
        if (
          !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
          date < "0001-01-01" ||
          !Number.isFinite(parsed.getTime()) ||
          parsed.toISOString().slice(0, 10) !== date
        ) {
          throw new Error("Subtask dates must be valid dates in YYYY-MM-DD format");
        }
      }
      if (p.title !== undefined) t.title = p.title;
      if (p.notes !== undefined) t.notes = p.notes;
      if (p.priority !== undefined) t.priority = p.priority;
      if (p.tags !== undefined) t.tags = p.tags;
      if (p.due !== undefined) t.due = p.due ?? undefined;
      if (p.link !== undefined) t.link = p.link;
      // A whole list (a new task's, or an older page's): its subtasks keep their ids, or take those of the same text.
      if (p.checklist !== undefined) t.checklist = withSubtaskIds(p.checklist, t.checklist);
      if (edited) t.checklist = edited;
      if (p.rank !== undefined) t.rank = p.rank;
      if (p.project !== undefined) t.project = p.project ?? undefined;
      if (p.owner !== undefined) t.owner = p.owner ?? undefined;
      break;
    }
    case "setLength":
      setLength(d, t, op.length);
      break;
    case "schedule":
      scheduleTask(d, t, op.day, op.time, op.length);
      break;
    case "unschedule":
      detach(d, t);
      t.day = undefined;
      break;
    case "setDay":
      detach(d, t);
      t.day = op.day;
      break;
    case "attach": {
      const s = d.session(op.sessionId);
      if (s) attach(d, t, s);
      break;
    }
    case "detach":
      detach(d, t);
      break;
    case "deleteTask":
      detach(d, t);
      d.removeTask(t._id);
      break;
  }
  return {};
}

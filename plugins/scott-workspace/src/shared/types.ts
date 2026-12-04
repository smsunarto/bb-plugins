// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/types.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
import type { Key } from "./i18n";
export type Status = "backlog" | "todo" | "progress" | "review" | "blocked" | "done" | "canceled";

export const STATUSES: [Status, string][] = [
  ["backlog", "Backlog"],
  ["todo", "Todo"],
  ["progress", "In Progress"],
  ["review", "In Review"],
  ["blocked", "Blocked"],
  ["done", "Done"],
  ["canceled", "Canceled"],
];
export const SNAME = Object.fromEntries(STATUSES) as Record<Status, string>;
export const PRIOS = ["No priority", "Urgent", "High", "Medium", "Low"];
/** Each status's name as people see it, in the language in use: t(STATUS_KEY[s]). SNAME stays English for agents and imports. */
export const STATUS_KEY = {
  backlog: "tasks.status.backlog",
  todo: "tasks.status.todo",
  progress: "tasks.status.progress",
  review: "tasks.status.review",
  blocked: "tasks.status.blocked",
  done: "tasks.status.done",
  canceled: "tasks.status.canceled",
} as const satisfies Record<Status, Key>;
/** Each priority's name as people see it, by number like PRIOS: t(PRIO_KEY[p]). */
export const PRIO_KEY = [
  "tasks.prio.0",
  "tasks.prio.1",
  "tasks.prio.2",
  "tasks.prio.3",
  "tasks.prio.4",
] as const satisfies readonly Key[];

export interface ChecklistItem {
  /**
   * The subtask's own id, made where it's created and never changed or reused within its task (ops.ts newSubtaskId):
   * every subtask write names it. Every stored subtask has one. A page loaded before ids (BBP-291) sends whole lists
   * without them, which the server takes only for a task with no subtasks, giving each a new id (withSubtaskIds).
   */
  id?: string;
  text: string;
  done: boolean;
  date?: string;
  /** A status other than Todo or Done (In Progress, Blocked, Canceled…); `done` stays what counts as finished. */
  status?: Status;
  /** Who owns it, like a task's owner: shown by their avatar, never notified. */
  owner?: TaskOwner;
}

export interface TaskFields {
  num: number;
  title: string;
  notes: string;
  status: Status;
  priority: number;
  tags: string[];
  /** Minutes. */
  length: number;
  /** YYYY-MM-DD, for tasks scheduled on a day without a time. */
  day?: string;
  sessionId?: string;
  /** Deadline, YYYY-MM-DD. */
  due?: string;
  link: string;
  checklist: ChecklistItem[];
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  /** Manual order; tasks without one sort by number. */
  rank?: number;
  /** Project id. */
  project?: string;
  /** Set when quick add's draft for it was written by a Claude model. */
  aiDraft?: "claude";
  /** Who owns it: a Slack person, shown by their avatar and never notified. */
  owner?: TaskOwner;
}

export interface TaskOwner {
  id: string;
  name: string;
  avatar?: string;
}

export interface SessionFields {
  day: string;
  /** Minutes from midnight. */
  start: number;
  end: number;
  title: string;
  tag?: string;
  /** Kept off the task-sessions calendar even while that setting is on. */
  unmirrored?: boolean;
  /** Made in the calendar and its popover still open: kept off Google until it's kept. */
  draft?: boolean;
  /** The Google event showing it on the task-sessions calendar (server-owned). */
  mirror?: { calendar: string; eventId: string; synced: string };
  mirrorJob?: string;
}

export interface ProjectFields {
  name: string;
  color: string;
  order: number;
  createdAt: number;
  icon?: string;
}

export interface TagFields {
  name: string;
  color: string;
  order: number;
}

type System = { _id: string; _creationTime: number };

/**
 * A task's title and description revisions: `r<rev>`, which the server assigns, raises on every write and save of the
 * field, and never reuses (src/server/docs.ts). While one of this page's writes to the field waits for its reply, the
 * page shows that write's id instead (shared/sync.ts optimisticOps). A text save names the revision it may replace.
 */
export interface FieldVersions {
  title: string;
  notes: string;
}

/** What the server sends with each task besides its fields: its row version and its text fields' versions. */
export interface TaskVersions {
  _rev?: number;
  _v?: FieldVersions;
}

export type Task = TaskFields & System & TaskVersions;
export type Session = SessionFields & System;
export type Tag = TagFields & System;
export type Project = ProjectFields & System;

export interface Snapshot {
  tasks: Task[];
  sessions: Session[];
  tags: Tag[];
  projects?: Project[];
  nextNum: number;
}

/** Task numbers to a page of the data:tasks query. */
export const TASK_PAGE = 100;
/** The pages of tasks to watch when the highest task number is `last`: through the page after it, so a new task's page is already watched. */
export const taskPages = (last: number): number => Math.floor(last / TASK_PAGE) + 2;

/** Task keys read WS-12 (yoji's read YJ-12). */
export const PREFIX = "WS";
export const idOf = (t: { num: number }): string => `${PREFIX}-${t.num}`;

/** The colour of a task with no tag. bb's theme decides it; yoji used its pink. */
export const NEUTRAL = "var(--muted-foreground)";

/**
 * Tag colours are theme variables, so tags follow bb's theme: the terminal palette's hues, closest to yoji's OKLCH
 * hues 240, 300, 78 and 158.
 */
export const DEFAULT_TAGS: TagFields[] = [
  { name: "website", color: "var(--ansi-4)", order: 0 },
  { name: "brand", color: "var(--ansi-5)", order: 1 },
  { name: "social", color: "var(--ansi-3)", order: 2 },
  { name: "docs", color: "var(--ansi-2)", order: 3 },
];

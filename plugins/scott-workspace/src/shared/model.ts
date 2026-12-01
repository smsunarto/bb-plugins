// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/model.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
// Read-side helpers over a snapshot, ported from the mockup's "derived" section.
import { isOverdue } from "./ops";
import { t } from "./i18n";
import { dayLabel, fromKey, nowMin, todayKey } from "./time";
import { NEUTRAL, type Project, type Session, type Snapshot, type Tag, type Task } from "./types";

/** A session's name: its title, else its one task's title, else how many tasks it holds. */
export const sessionName = (title: string, tasks: readonly { title: string }[]): string =>
  title ||
  (tasks.length === 1
    ? tasks[0].title
    : tasks.length
      ? t("tasks.count", { count: tasks.length })
      : t("tasks.session.new"));

export class Model {
  readonly tasks: Task[];
  readonly sessions: Session[];
  readonly tags: Tag[];
  readonly projects: Project[];
  private readonly projectMap = new Map<string, Project>();
  readonly nextNum: number;
  private readonly taskMap = new Map<string, Task>();
  private readonly sessionMap = new Map<string, Session>();
  private readonly tagMap = new Map<string, Tag>();
  private readonly inSession = new Map<string, Task[]>();

  constructor(snap: Snapshot) {
    this.tasks = snap.tasks;
    this.sessions = snap.sessions;
    this.tags = [...snap.tags].sort((a, b) => a.order - b.order);
    this.nextNum = snap.nextNum;
    this.projects = [...(snap.projects ?? [])].sort((a, b) => a.order - b.order);
    for (const p of this.projects) this.projectMap.set(p._id, p);
    for (const t of this.tasks) this.taskMap.set(t._id, t);
    for (const s of this.sessions) this.sessionMap.set(s._id, s);
    for (const g of this.tags) this.tagMap.set(g.name, g);
    for (const t of this.tasks) {
      if (!t.sessionId || t.status === "canceled") continue;
      const list = this.inSession.get(t.sessionId);
      if (list) list.push(t);
      else this.inSession.set(t.sessionId, [t]);
    }
  }

  static empty(): Model {
    return new Model({ tasks: [], sessions: [], tags: [], nextNum: 1 });
  }

  get tagNames(): string[] {
    return this.tags.map((t) => t.name);
  }

  isTag(name: string): boolean {
    return this.tagMap.has(name);
  }

  tagColor(name: string | undefined | null): string {
    return (name && this.tagMap.get(name)?.color) || NEUTRAL;
  }

  project(id: string | null | undefined): Project | undefined {
    return id ? this.projectMap.get(id) : undefined;
  }

  task(id: string | null | undefined): Task | undefined {
    return id ? this.taskMap.get(id) : undefined;
  }

  session(id: string | null | undefined): Session | undefined {
    return id ? this.sessionMap.get(id) : undefined;
  }

  sessionOf(t: Task | undefined): Session | undefined {
    return t && t.sessionId ? this.sessionMap.get(t.sessionId) : undefined;
  }

  tasksIn(s: Session): Task[] {
    return this.inSession.get(s._id) ?? [];
  }

  whenDay(t: Task): string | undefined {
    const s = this.sessionOf(t);
    return s ? s.day : t.day;
  }

  isPast(s: Session): boolean {
    const tk = todayKey();
    return s.day < tk || (s.day === tk && s.end <= nowMin());
  }

  overdue(t: Task): boolean {
    return isOverdue(t, this.sessionOf(t), todayKey(), nowMin());
  }

  overCount(): number {
    return this.tasks.filter((t) => this.overdue(t)).length;
  }

  tcolor(t: Task): string {
    return t.tags.length ? this.tagColor(t.tags[0]) : NEUTRAL;
  }

  sessionColor(s: Session): string {
    if (s.tag) return this.tagColor(s.tag);
    const t = this.tasksIn(s).find((x) => x.tags.length);
    return t ? this.tagColor(t.tags[0]) : NEUTRAL;
  }

  sessionName(s: Session): string {
    return sessionName(s.title, this.tasksIn(s));
  }

  solo(s: Session): boolean {
    return !s.title && this.tasksIn(s).length === 1;
  }

  whenLabel(t: Task): string {
    const s = this.sessionOf(t);
    const day = s?.day ?? t.day;
    return day ? dayLabel(day) : "";
  }

  whenSort(t: Task): number {
    const s = this.sessionOf(t),
      d = s ? s.day : t.day;
    if (!d) return 9e15;
    return fromKey(d).getTime() + (s ? s.start : 1439) * 6e4;
  }

  /** The session happening now, the next one today, and all of today's sessions in order. */
  curNext(): { cur?: Session; next?: Session; today: Session[] } {
    const tk = todayKey(),
      nm = nowMin();
    const today = this.sessions.filter((s) => s.day === tk).sort((a, b) => a.start - b.start);
    return {
      cur: today.find((s) => s.start <= nm && nm < s.end),
      next: today.find((s) => s.start > nm),
      today,
    };
  }
}

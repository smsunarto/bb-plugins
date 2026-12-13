// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/actions.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
import { experimental_copyToClipboard } from "@get-bb/plugin-sdk/app";
import { liveQuery } from "./splitBridge";
import {
  findPeople,
  getIntegrationsSource,
  integrationError,
  openExternal,
  type Person,
} from "./integrationsData";
// Commands, ported from the mockup's "selection + commands" section. They read the live
// model and UI state, so menus and shortcuts always act on what's on screen.
import type { ReactNode } from "react";
import { parseDateOnly, parseLen, parseQuick } from "../../shared/parse";
import { t as tr } from "../../shared/i18n";
import {
  addDays,
  day0,
  dayLabel,
  dayTime,
  dkey,
  dur,
  longDate,
  match,
  monthDay,
  range,
  todayKey,
  trunc,
  tshort,
} from "../../shared/time";
import { DUR, EASE, easeCss } from "../../shared/motion";
import { subtaskEdit, type Op } from "../../shared/ops";
import {
  idOf,
  NEUTRAL,
  PRIO_KEY,
  STATUS_KEY,
  STATUSES,
  type ChecklistItem,
  type Status,
  type Task,
  type TaskOwner,
} from "../../shared/types";
import {
  act,
  actBatch,
  actMany,
  getModel,
  errorText,
  projectAct,
  run,
  tagAct,
  trashPage,
  redo as redoData,
  undo as undoData,
  undoable,
  isLocked,
  onOpenRemoved,
  untrash,
  type TrashEntry,
} from "./data";
import { draftOf, hasLocal, save as saveText, shownOf, type SaveHooks, type Shown } from "./saver";
import type { BatchOp } from "../../shared/sync";
import {
  extend,
  isTaskKey,
  NO_PICKS,
  parseKey,
  rangeTo,
  selectAll,
  toggleRow,
  type Picks,
} from "../../shared/selection";
import { Dot, I, OwnerFace, PrioIcon, ProjectIcon, StatusIcon } from "./icons";
import { Rich } from "./layers/SettingsLanguage";
import type { Key } from "../../shared/i18n";
import {
  closeTop,
  getUI,
  onLayerClose,
  pushLayer,
  removeLayer,
  setUI,
  toast,
  type DateFilter,
  type Filters,
  type MenuItem,
  type MenuSpec,
  type Picker,
  type QuickDraft,
  type UI,
} from "./store";
import {
  orderBefore,
  moveToGroupOps,
  reorderOps,
  TAG_COLORS,
  tagNameError,
  tagSlug,
} from "../../shared/edits";
import {
  flatRows,
  groups,
  listRows,
  subtaskStatus,
  withSubtaskStatus,
  type GroupTarget,
} from "../../shared/tasksModel";

export { TAG_COLORS, tagSlug };
import { openTab, openTask } from "./Tabs";

/**
 * Writes subtask `it` of task `id` as `next` (null removes it), by its id: it lands on that subtask wherever it is now,
 * or the server refuses it (ops.ts editedSubtasks), never on another subtask.
 */
export const writeSubtask = (
  id: string,
  it: ChecklistItem,
  next: ChecklistItem | null,
  msg?: ReactNode,
) => act({ kind: "updateTask", id, patch: { subtasks: [subtaskEdit(it, next)] } }, msg);

/** Subtask `sub` (its id) of task `id` as the page has it now, wherever it is in the list. */
export const subtaskOf = (id: string, sub: string | undefined): ChecklistItem | undefined =>
  sub
    ? getModel()
        .task(id)
        ?.checklist.find((x) => x.id === sub)
    : undefined;

export const HOUR = 52;

/** Runs after React has committed the current update. */
export const afterRender = (fn: () => void): void => {
  requestAnimationFrame(() => requestAnimationFrame(fn));
};

const Id = ({ t }: { t: Task }) => <span className="id">{idOf(t)}</span>;

export function selTargets(): Task[] {
  const ui = getUI(),
    m = getModel();
  if (ui.picked.length) return ui.picked.map((id) => m.task(id)).filter((t): t is Task => !!t);
  if (!ui.sel) return [];
  if (ui.sel.kind === "task") {
    const t = m.task(ui.sel.id);
    return t ? [t] : [];
  }
  const b = m.session(ui.sel.id);
  return b ? m.tasksIn(b) : [];
}

export function openMenu(spec: MenuSpec): void {
  closeBlockPop();
  pushLayer({ kind: "modal", type: "menu", spec });
}

export type PickKind = "status" | "prio" | "tags" | "project" | "len" | "link" | "when" | "owner";

/** Who a task can be given to, fetched from Slack once per launch. */
let owners: Promise<Person[]> | null = null,
  ownersNow: Person[] | null = null;
/** The last three people you made an owner, newest first; 1, 2 and 3 pick them in the owner menu. */
const RECENT_OWNERS = "scott-workspace.recentOwners";
const recentOwners = (): Person[] => {
  try {
    return (JSON.parse(localStorage.getItem(RECENT_OWNERS) || "[]") as Person[]).slice(0, 3);
  } catch {
    return [];
  }
};
const noteOwner = (p: Person) =>
  localStorage.setItem(
    RECENT_OWNERS,
    JSON.stringify([p, ...recentOwners().filter((x) => x.id !== p.id)].slice(0, 3)),
  );

/** The owner menu's rows: before you type, your recent owners (1–3), No owner when one is set, then everyone; typing ranks names that start with it first. */
export function ownerItems(
  q: string,
  people: Person[],
  owned: boolean,
  isCurrent: (p: Person) => boolean,
  set: (p: Person | null) => void,
): MenuItem[] {
  const row = (p: Person, extra: Partial<MenuItem> = {}): MenuItem => ({
    label: p.name,
    icon: <OwnerFace o={p} />,
    current: isCurrent(p),
    run: () => (noteOwner(p), set(p)),
    ...extra,
  });
  const none: MenuItem[] =
    owned && match(tr("tasks.owner.none"), q)
      ? [{ label: tr("tasks.owner.none"), icon: I.x, run: () => set(null) }]
      : [];
  if (q.trim())
    return [
      ...findPeople(people, q)
        .slice(0, 60)
        .map((p) => row(p)),
      ...none,
    ];
  const recent = recentOwners().map((r) => people.find((p) => p.id === r.id) ?? r);
  const seen = new Set(recent.map((p) => p.id));
  return [
    ...recent.map((p, i) =>
      row(p, { num: i + 1, keys: [String(i + 1)], sec: tr("tasks.owner.recent") }),
    ),
    ...none.map((x) => ({ ...x, sec: recent.length ? tr("tasks.owner.recent") : undefined })),
    ...people
      .filter((p) => !seen.has(p.id))
      .map((p) => row(p, { sec: recent.length ? tr("tasks.owner.everyone") : undefined })),
  ];
}

export const ownerOf = (p: Person | null): TaskOwner | undefined =>
  p ? { id: p.id, name: p.name, ...(p.avatar ? { avatar: p.avatar } : {}) } : undefined;

/** O on a hovered subtask: who owns it. */
export function pickSubtaskOwner(id: string, sub: string | undefined): void {
  const p = subtaskOwnerMenu(id, sub);
  if (!p) return;
  if ("items" in p) return openMenu(p);
  if (p.ready)
    void p.ready.then(
      () => pickSubtaskOwner(id, sub),
      (e: unknown) => toast(integrationError(e), false, "error"),
    );
}

export function subtaskOwnerMenu(id: string, sub: string | undefined): Picker | undefined {
  const it = subtaskOf(id, sub);
  if (!it) return;
  if (!ownersNow) return { note: tr("tasks.owner.loading"), ready: loadOwners() };
  const people = ownersNow;
  return spec({
    ctx: tr("tasks.subtask.ctx", { title: it.text }),
    placeholder: tr("tasks.owner.set"),
    numbers: true,
    items: (q) => {
      const now = subtaskOf(id, sub);
      return ownerItems(
        q,
        people,
        !!now?.owner,
        (p) => now?.owner?.id === p.id,
        (p) => {
          const base = subtaskOf(id, sub) ?? it;
          const { owner: _, ...rest } = base;
          void writeSubtask(
            id,
            base,
            p ? { ...rest, owner: ownerOf(p) } : rest,
            <>
              {trunc(it.text, 28)} → <b>{p?.name ?? tr("tasks.owner.none")}</b>
            </>,
          );
        },
      );
    },
  });
}

export function loadOwners(): Promise<Person[]> {
  const source = getIntegrationsSource();
  if (!source) return Promise.reject(new Error(tr("tasks.owner.connectSlack")));
  if (!owners) {
    owners = source.owners().then((list) => (ownersNow = list));
    owners.catch(() => (owners = null));
  }
  return owners;
}

/** The project menu's rows: No project, every project, and Create project “…” for a new name. */
export function projectItems(
  q: string,
  isCurrent: (project: string | null) => boolean,
  set: (project: string | null, label: string) => void,
): MenuItem[] {
  const mm = getModel();
  const opts: MenuItem[] = [
    {
      label: tr("tasks.noProject"),
      icon: <ProjectIcon />,
      current: isCurrent(null),
      run: () => set(null, tr("tasks.noProject")),
    },
    ...mm.projects.map((p) => ({
      label: p.name,
      icon: <ProjectIcon c={p.color} icon={p.icon} />,
      current: isCurrent(p._id),
      run: () => set(p._id, p.name),
    })),
  ].filter((o) => match(o.label, q));
  const name = q.trim();
  if (name && !mm.projects.some((p) => p.name.toLowerCase() === name.toLowerCase()))
    opts.push({
      label: tr("tasks.project.create", { name }),
      icon: I.plus,
      run: () =>
        void createProject(name).then((id) => {
          if (id) set(id, name);
        }),
    });
  return opts;
}

/** One letter per status in the status menu: S then D marks done. Numbers work too, as they do for priority (P then 0–4). */
const STATUS_LETTERS: Record<Status, string> = {
  backlog: "B",
  todo: "T",
  progress: "P",
  review: "R",
  blocked: "K",
  done: "D",
  canceled: "C",
};

/** S, P, L, ⇧P, O, ⇧D, ⇧E: a value item's menu for the selection, or the picked rows. */
export function pick(kind: PickKind): void {
  // The selected task's Undo or Redo is out: none of its pickers opens (its actions are refused anyway, data.ts busy).
  const sel = getUI().sel;
  if (!getUI().picked.length && sel?.kind === "task" && isLocked(sel.id))
    return void toast(tr("tasks.lockedRow"), false, "error");
  const p = pickMenu(kind);
  if (!p) return;
  if ("items" in p) return openMenu(p);
  if (p.ready)
    void p.ready.then(
      () => pick(kind),
      (e: unknown) => toast(integrationError(e), false, "error"),
    );
  else toast(p.note);
}

const spec = (s: MenuSpec): MenuSpec => s;

/** A value item's picker, for its hover card in a context menu or as a menu of its own (`pick`). */
export function pickMenu(kind: PickKind): Picker | undefined {
  const p = pickerFor(kind);
  if (p && "items" in p) p.rows = selTargets().map((x) => x._id);
  return p;
}

function pickerFor(kind: PickKind): Picker | undefined {
  const ui = getUI(),
    m = getModel();
  if (ui.picked.length) return pickBulk(kind);
  if (!ui.sel) return { note: tr("tasks.note.selectFirst") };
  const isB = ui.sel.kind === "block",
    b = isB ? m.session(ui.sel.id) : undefined;
  if (isB && !b) return;
  const targets = selTargets();
  const many = !isB && targets.length > 1;
  if (many && (kind === "len" || kind === "link" || kind === "when"))
    return { note: tr("tasks.note.pickOne") };
  const blockMode = !!b && (!!b.title || targets.length !== 1);
  const t = blockMode ? undefined : targets[0];
  if (!blockMode && !t) return;
  const bid = b?._id ?? "",
    tid = t?._id ?? "",
    ids = targets.map((x) => x._id);
  const liveB = () => getModel().session(bid);
  const liveT = () => getModel().task(tid);
  const ctx: ReactNode = blockMode ? (
    <>
      {m.sessionName(b!)}
      {targets.length > 1 ? ` · ${tr("tasks.count", { count: targets.length })}` : ""}
    </>
  ) : many ? (
    tr("tasks.count", { count: targets.length })
  ) : (
    <>
      <Id t={t!} /> {t!.title}
    </>
  );
  const subj: ReactNode = blockMode ? (
    trunc(m.sessionName(b!), 28)
  ) : many ? (
    tr("tasks.count", { count: targets.length })
  ) : (
    <Id t={t!} />
  );
  const to = (label: ReactNode) => (
    <>
      {subj} → <b>{label}</b>
    </>
  );

  if (kind === "owner") {
    if (!targets.length) return { note: tr("tasks.note.sessionEmpty") };
    if (!ownersNow) {
      return { note: tr("tasks.owner.loading"), ready: loadOwners() };
    }
    const people = ownersNow;
    return spec({
      ctx,
      placeholder: tr("tasks.owner.set"),
      numbers: true,
      items: (q) => {
        const mm = getModel(),
          cur = ids.map((id) => mm.task(id)).filter((x): x is Task => !!x);
        const set = (owner: Person | null) => {
          void actMany(
            cur
              .filter((x) => (x.owner?.id ?? null) !== (owner?.id ?? null))
              .map((x) => ({
                kind: "updateTask" as const,
                id: x._id,
                patch: { owner: ownerOf(owner) ?? null },
              })),
            to(owner?.name ?? tr("tasks.owner.none")),
          );
          flashTasks(ids);
        };
        return ownerItems(
          q,
          people,
          cur.some((x) => x.owner),
          (p) => cur.every((x) => x.owner?.id === p.id),
          set,
        );
      },
    });
  }

  if (kind === "project") {
    if (!targets.length) return { note: tr("tasks.note.sessionEmpty") };
    return spec({
      ctx,
      placeholder: tr("tasks.project.moveTo"),
      items: (q) => {
        const mm = getModel(),
          cur = ids.map((id) => mm.task(id)).filter((x): x is Task => !!x);
        return projectItems(
          q,
          (id) => cur.every((x) => (mm.project(x.project) ? (x.project ?? null) : null) === id),
          (project, label) => {
            void actMany(
              cur
                .filter((x) => (x.project ?? null) !== project)
                .map((x) => ({ kind: "updateTask" as const, id: x._id, patch: { project } })),
              to(label),
            );
            flashTasks(ids);
          },
        );
      },
    });
  }

  if (kind === "status" || kind === "prio") {
    if (!targets.length)
      return {
        note: <Rich text={tr("tasks.note.sessionEmptyAdd")} parts={{ key: <b>A</b> }} />,
      };
    const list =
      kind === "status"
        ? STATUSES.map(([id], i) => ({
            id: id as Status | number,
            label: tr(STATUS_KEY[id]),
            icon: <StatusIcon s={id} />,
            num: i + 1,
            letter: STATUS_LETTERS[id],
          }))
        : PRIO_KEY.map((k, i) => ({
            id: i as Status | number,
            label: tr(k),
            icon: <PrioIcon p={i} />,
            num: i,
            letter: "",
          }));
    return spec({
      ctx,
      placeholder: kind === "status" ? tr("tasks.status.change") : tr("tasks.prio.set"),
      numbers: true,
      letters: kind === "status",
      items: (q) => {
        const cur = ids.map((id) => getModel().task(id)).filter((x): x is Task => !!x);
        return list
          .filter((o) => match(o.label, q))
          .map((o) => ({
            ...o,
            keys: q ? [] : [kind === "status" ? o.letter : String(o.num)],
            current:
              cur.length > 0 &&
              cur.every((x) => (kind === "status" ? x.status : x.priority) === o.id),
            run: () => {
              void act(
                kind === "status"
                  ? { kind: "setStatus", ids, status: o.id as Status }
                  : { kind: "setPriority", ids, priority: o.id as number },
                to(o.label),
              );
              flashTasks(ids);
            },
          }));
      },
    });
  }

  if (kind === "tags") {
    if (blockMode)
      return spec({
        ctx,
        placeholder: tr("tasks.session.color"),
        items: (q) => {
          const mm = getModel(),
            cur = liveB();
          const opts: { id: string | null; label: string; icon: ReactNode; sub?: string }[] = [
            ...mm.tagNames.map((k) => ({ id: k, label: k, icon: <Dot c={mm.tagColor(k)} /> })),
            {
              id: null,
              label: tr("tasks.noTag"),
              icon: <Dot c={NEUTRAL} />,
              sub: tr("tasks.session.useTaskColors"),
            },
          ];
          return opts
            .filter((o) => match(o.label, q))
            .map((o) => ({
              ...o,
              current: (cur?.tag ?? null) === o.id,
              run: () => void act({ kind: "updateSession", id: bid, tag: o.id }, to(o.label)),
            }));
        },
      });
    return spec({
      ctx,
      placeholder: tr("tasks.tags.add"),
      multi: true,
      items: (q) => {
        const mm = getModel(),
          cur = ids.map((id) => mm.task(id)).filter((x): x is Task => !!x);
        return mm.tagNames
          .filter((k) => match(k, q))
          .map((k): MenuItem => ({
            label: k,
            icon: <Dot c={mm.tagColor(k)} />,
            checked: cur.length > 0 && cur.every((x) => x.tags.includes(k)),
            run: () => {
              const live = ids.map((id) => getModel().task(id)).filter((x): x is Task => !!x);
              const all = live.every((x) => x.tags.includes(k));
              void actMany(
                live.map((x) => ({
                  kind: "updateTask",
                  id: x._id,
                  patch: {
                    tags: all
                      ? x.tags.filter((y) => y !== k)
                      : x.tags.includes(k)
                        ? x.tags
                        : [...x.tags, k],
                  },
                })),
                many
                  ? to(tr(all ? "tasks.tags.removed" : "tasks.tags.added", { tag: k }))
                  : undefined,
              );
              flashTasks(ids);
            },
          }))
          .concat(
            tagPickerExtras(q, (name) => {
              const live = ids.map((id) => getModel().task(id)).filter((x): x is Task => !!x);
              void actMany(
                live
                  .filter((x) => !x.tags.includes(name))
                  .map((x) => ({
                    kind: "updateTask",
                    id: x._id,
                    patch: { tags: [...x.tags, name] },
                  })),
              );
            }),
          );
      },
    });
  }

  if (kind === "len") {
    const LENS = [15, 30, 45, 60, 90, 120, 180, 240];
    const curLen = blockMode ? b!.end - b!.start : t!.length;
    const apply = (mins: number) => {
      if (blockMode) {
        const s = liveB();
        if (s)
          void act(
            {
              kind: "moveSession",
              id: bid,
              day: s.day,
              start: s.start,
              end: Math.min(1440, s.start + mins),
            },
            to(dur(mins)),
          );
      } else void act({ kind: "setLength", id: tid, length: mins }, to(dur(mins)));
    };
    return spec({
      ctx,
      placeholder: blockMode ? tr("tasks.len.session") : tr("tasks.len.task"),
      items: (q) => {
        const pm = q ? parseLen(q) : null,
          out: MenuItem[] = [];
        if (pm && !LENS.includes(pm))
          out.push({ label: dur(pm), icon: I.enter, keys: ["↵"], run: () => apply(pm) });
        LENS.filter((x) => !q || x === pm || dur(x).includes(q)).forEach((x) =>
          out.push({ label: dur(x), icon: I.len, current: x === curLen, run: () => apply(x) }),
        );
        return out;
      },
    });
  }

  if (kind === "link") {
    // Answers the write, so the dialog's kept text goes only once it's written (saver.ts useDialogText).
    const apply = (v: string) =>
      act(
        { kind: "updateTask", id: tid, patch: { link: v } },
        v ? tr("tasks.link.added") : tr("tasks.link.removed"),
      );
    return spec({
      ctx,
      keep: { id: tid, slot: "link" },
      placeholder: liveT()?.link ? tr("tasks.link.replace") : tr("tasks.link.paste"),
      items: (q) => {
        const out: MenuItem[] = [];
        if (/^https?:\/\/\S+$/i.test(q))
          out.push({ label: q, icon: I.link, keys: ["↵"], run: () => apply(q) });
        const cur = liveT()?.link;
        if (cur && !q)
          out.push(
            { label: tr("tasks.link.open"), icon: I.link, run: () => openExternal(cur) },
            {
              label: tr("tasks.link.copy"),
              icon: I.link,
              run: () => void copyTaskText(cur, "link"),
            },
            { label: tr("tasks.link.remove"), icon: I.x, run: () => apply("") },
          );
        return out;
      },
    });
  }

  // when
  const len = blockMode ? b!.end - b!.start : t!.length || 60;
  const apply = (day: string, time: number | null, L?: number | null) => {
    const msg = to(time != null ? dayTime(dayLabel(day), tshort(time)) : dayLabel(day));
    if (blockMode) {
      const s = liveB();
      if (!s) return;
      const BL = s.end - s.start;
      void act(
        {
          kind: "moveSession",
          id: bid,
          day,
          start: time ?? s.start,
          end: time != null ? Math.min(1440, time + BL) : s.end,
        },
        msg,
      );
    } else void act({ kind: "schedule", id: tid, day, time, length: L ?? undefined }, msg);
  };
  const days = quickDays();
  const scheduled = !blockMode && !!(t!.sessionId || t!.day);
  return spec({
    ctx,
    placeholder: blockMode ? tr("tasks.when.moveSession") : tr("tasks.when.schedule"),
    items: (q) => {
      const out: MenuItem[] = [];
      if (q) {
        const p = parseQuick(q, getModel());
        if (!blockMode) p.time = null;
        if (p.day || p.time != null) {
          const day = p.day || todayKey(),
            L = blockMode ? len : p.length || len;
          out.push({
            label:
              p.time != null
                ? dayTime(longDate(day), range(p.time, Math.min(1440, p.time + L)))
                : longDate(day),
            icon: I.enter,
            keys: ["↵"],
            run: () => apply(day, p.time, blockMode ? null : p.length),
          });
        }
      }
      days
        .filter((o) => match(o.label + " " + o.sub, q))
        .forEach((o) =>
          out.push({ label: o.label, sub: o.sub, icon: I.cal, run: () => apply(o.day, null) }),
        );
      const due = !blockMode && !!liveT()?.due;
      if ((scheduled || due) && match(`${tr("tasks.when.clear")} clear remove unschedule`, q))
        out.push({
          label: tr("tasks.when.clear"),
          icon: I.x,
          run: () =>
            void actMany(
              [
                ...(scheduled ? [{ kind: "unschedule" as const, id: tid }] : []),
                ...(due ? [{ kind: "updateTask" as const, id: tid, patch: { due: null } }] : []),
              ],
              to(tr("tasks.dateFilter.none")),
            ),
        });
      return out;
    },
  });
}

/* ---------- bulk edits on picked rows ---------- */

/** The picked rows that still exist, as tasks and as subtasks of their task. */
export function pickedRows(
  ui: UI = getUI(),
  m = getModel(),
): { tasks: Task[]; subs: { t: Task; it: ChecklistItem }[] } {
  const tasks: Task[] = [],
    subs: { t: Task; it: ChecklistItem }[] = [];
  for (const k of ui.picked) {
    const { task, sub } = parseKey(k),
      t = m.task(task);
    if (!t) continue;
    if (sub === undefined) tasks.push(t);
    else {
      const it = t.checklist.find((x) => x.id === sub);
      if (it) subs.push({ t, it });
    }
  }
  return { tasks, subs };
}

/** "3 tasks", "2 subtasks" or "3 tasks, 2 subtasks". */
export const pickedLabel = (tasks: number, subs: number): string =>
  tasks && subs
    ? tr("tasks.picked.both", {
        tasks: tr("tasks.count", { count: tasks }),
        subtasks: tr("tasks.subtasks.count", { count: subs }),
      })
    : tasks
      ? tr("tasks.count", { count: tasks })
      : subs
        ? tr("tasks.subtasks.count", { count: subs })
        : "";

/**
 * One write per task with picked subtasks: `edit` maps each picked subtask, and null removes it. Each edit names its
 * subtask by id, so it lands on the picked subtask wherever it is now, or the whole batch is refused: a subtask (or its
 * task) another window deleted is still named, from its picked copy, so the server refuses rather than skips it.
 */
function subtaskOps(
  subs: { t: Task; it: ChecklistItem }[],
  edit: (it: ChecklistItem) => ChecklistItem | null,
): BatchOp[] {
  const by = new Map<string, ChecklistItem[]>();
  for (const { t, it } of subs) by.set(t._id, [...(by.get(t._id) ?? []), it]);
  return [...by].flatMap(([id, items]): BatchOp[] => {
    const t = getModel().task(id);
    const subtasks = items.flatMap((picked) => {
      // The subtask as it is now, so a field is set from what it holds; picked by id, wherever it moved.
      const it = t?.checklist.find((x) => x.id === picked.id) ?? picked;
      return [subtaskEdit(it, edit(it))];
    });
    return subtasks.length ? [{ kind: "updateTask", id, patch: { subtasks } }] : [];
  });
}

/**
 * S, P, L, ⇧P, O and ⇧D with rows picked: the single-task menus, applied to every picked row in one tasks:batch call.
 * The subtasks are the ones picked when the menu opened, by id, so the count it shows is what's sent: one another window
 * deleted meanwhile makes the server refuse the whole change (subtaskOps), never apply it to the rest.
 */
function pickBulk(kind: PickKind): Picker | undefined {
  const { tasks, subs } = pickedRows();
  if (!tasks.length && !subs.length) return;
  if (kind === "len" || kind === "link") return { note: tr("tasks.note.pickOne") };
  const taskOnly = kind === "prio" || kind === "tags" || kind === "project";
  if (taskOnly && !tasks.length)
    return {
      note: tr(
        kind === "prio"
          ? "tasks.bulk.noPriority"
          : kind === "tags"
            ? "tasks.bulk.noTags"
            : "tasks.bulk.noProject",
      ),
    };
  const label = pickedLabel(tasks.length, taskOnly ? 0 : subs.length);
  const to = (what: ReactNode) => (
    <>
      {label} → <b>{what}</b>
    </>
  );
  const flashed = [...tasks.map((t) => t._id), ...(taskOnly ? [] : subs.map((s) => s.t._id))];
  const commit = (ops: BatchOp[], msg?: ReactNode) => {
    void actBatch(ops, msg);
    flashTasks(flashed);
  };
  const ctx = label;

  if (kind === "status" || kind === "prio") {
    return spec({
      ctx,
      placeholder: kind === "status" ? tr("tasks.status.change") : tr("tasks.prio.set"),
      numbers: true,
      letters: kind === "status",
      items: (q) => {
        const cur = pickedRows();
        if (kind === "prio")
          return PRIO_KEY.map((k) => tr(k))
            .map((l, i) => ({
              label: l,
              icon: <PrioIcon p={i} />,
              num: i,
              keys: q ? [] : [String(i)],
              current: cur.tasks.every((x) => x.priority === i),
              run: () =>
                commit(
                  [{ kind: "setPriority", ids: cur.tasks.map((x) => x._id), priority: i }],
                  to(l),
                ),
            }))
            .filter((o) => match(o.label, q));
        const now = [
          ...cur.tasks.map((x) => x.status),
          ...cur.subs.map((x) => subtaskStatus(x.it)),
        ];
        return STATUSES.map(([s], i) => ({
          label: tr(STATUS_KEY[s]),
          icon: <StatusIcon s={s} />,
          num: i + 1,
          keys: q ? [] : [STATUS_LETTERS[s]],
          current: now.every((x) => x === s),
          run: () =>
            commit(
              [
                ...(cur.tasks.length
                  ? [{ kind: "setStatus" as const, ids: cur.tasks.map((x) => x._id), status: s }]
                  : []),
                ...subtaskOps(subs, (it) => withSubtaskStatus(it, s)),
              ],
              to(tr(STATUS_KEY[s])),
            ),
        })).filter((o) => match(o.label, q));
      },
    });
  }

  if (kind === "tags")
    return spec({
      ctx,
      placeholder: tr("tasks.tags.add"),
      multi: true,
      items: (q) => {
        const mm = getModel(),
          cur = pickedRows().tasks;
        return mm.tagNames
          .filter((k) => match(k, q))
          .map((k): MenuItem => ({
            label: k,
            icon: <Dot c={mm.tagColor(k)} />,
            checked: cur.length > 0 && cur.every((x) => x.tags.includes(k)),
            run: () => {
              const live = pickedRows().tasks,
                all = live.every((x) => x.tags.includes(k));
              commit(
                live
                  .filter((x) => all || !x.tags.includes(k))
                  .map((x) => ({
                    kind: "updateTask",
                    id: x._id,
                    patch: { tags: all ? x.tags.filter((y) => y !== k) : [...x.tags, k] },
                  })),
                to(tr(all ? "tasks.tags.removed" : "tasks.tags.added", { tag: k })),
              );
            },
          }))
          .concat(
            tagPickerExtras(q, (name) =>
              commit(
                pickedRows()
                  .tasks.filter((x) => !x.tags.includes(name))
                  .map((x) => ({
                    kind: "updateTask",
                    id: x._id,
                    patch: { tags: [...x.tags, name] },
                  })),
                to(tr("tasks.tags.added", { tag: name })),
              ),
            ),
          );
      },
    });

  if (kind === "project")
    return spec({
      ctx,
      placeholder: tr("tasks.project.moveTo"),
      items: (q) => {
        const mm = getModel(),
          cur = pickedRows().tasks;
        return projectItems(
          q,
          (id) => cur.every((x) => (mm.project(x.project) ? (x.project ?? null) : null) === id),
          (project, name) =>
            commit(
              cur
                .filter((x) => (x.project ?? null) !== project)
                .map((x) => ({ kind: "updateTask", id: x._id, patch: { project } })),
              to(name),
            ),
        );
      },
    });

  if (kind === "owner") {
    if (!ownersNow) {
      return { note: tr("tasks.owner.loading"), ready: loadOwners() };
    }
    const people = ownersNow;
    return spec({
      ctx,
      placeholder: tr("tasks.owner.set"),
      numbers: true,
      items: (q) => {
        const cur = pickedRows(),
          owners = [...cur.tasks.map((x) => x.owner), ...cur.subs.map((x) => x.it.owner)];
        return ownerItems(
          q,
          people,
          owners.some(Boolean),
          (p) => owners.every((o) => o?.id === p.id),
          (p) => {
            const owner = ownerOf(p);
            commit(
              [
                ...cur.tasks
                  .filter((x) => (x.owner?.id ?? null) !== (p?.id ?? null))
                  .map((x): BatchOp => ({
                    kind: "updateTask",
                    id: x._id,
                    patch: { owner: owner ?? null },
                  })),
                ...subtaskOps(subs, (it) => {
                  const { owner: _, ...rest } = it;
                  return owner ? { ...rest, owner } : rest;
                }),
              ],
              to(p?.name ?? tr("tasks.owner.none")),
            );
          },
        );
      },
    });
  }

  // when: a day for every picked row, as the single-task menu sets it (a task in a session leaves it for that day's All day row).
  const apply = (day: string | null) => {
    const cur = pickedRows(),
      ops: BatchOp[] = [];
    for (const t of cur.tasks) {
      if (day) ops.push({ kind: "schedule", id: t._id, day, time: null });
      else {
        if (t.sessionId || t.day) ops.push({ kind: "unschedule", id: t._id });
        if (t.due) ops.push({ kind: "updateTask", id: t._id, patch: { due: null } });
      }
    }
    ops.push(
      ...subtaskOps(subs, (it) => {
        const { date: _, ...rest } = it;
        return day ? { ...rest, date: day } : rest;
      }),
    );
    commit(ops, to(day ? dayLabel(day) : tr("tasks.dateFilter.none")));
  };
  return spec({
    ctx,
    placeholder: tr("tasks.when.date"),
    items: (q) => {
      const out: MenuItem[] = [];
      const day = q ? parseQuick(q, getModel()).day || parseDateOnly(q) : null;
      if (day)
        out.push({ label: longDate(day), icon: I.enter, keys: ["↵"], run: () => apply(day) });
      quickDays()
        .filter((o) => match(o.label + " " + o.sub, q))
        .forEach((o) =>
          out.push({ label: o.label, sub: o.sub, icon: I.cal, run: () => apply(o.day) }),
        );
      const cur = pickedRows();
      if (
        (cur.tasks.some((t) => t.sessionId || t.day || t.due) || cur.subs.some((x) => x.it.date)) &&
        match(`${tr("tasks.when.clear")} clear remove unschedule`, q)
      )
        out.push({ label: tr("tasks.when.clear"), icon: I.x, run: () => apply(null) });
      return out;
    },
  });
}

/** Delete with rows picked: asks once, naming the count, then deletes them all as one undoable step. */
function deletePicked(): void {
  const ui = getUI(),
    { tasks, subs } = pickedRows(ui);
  const ids = new Set(tasks.map((t) => t._id)),
    orphans = subs.filter((s) => !ids.has(s.t._id));
  const label = pickedLabel(tasks.length, orphans.length);
  if (!label) return;
  const go = () => {
    void actBatch(
      [
        ...tasks.map((t): BatchOp => ({ kind: "deleteTask", id: t._id })),
        ...subtaskOps(orphans, () => null),
      ],
      tr("tasks.toast.deleted", { what: label }),
    );
    setUI({
      picked: [],
      pickAnchor: null,
      sel: null,
      detail: ui.detail && ids.has(ui.detail) ? null : ui.detail,
    });
  };
  if (tasks.length + orphans.length === 1) return go();
  openMenu({
    ctx: tr("tasks.delete.ask", { what: label }),
    placeholder: tr("tasks.delete.hint"),
    bare: true,
    items: () => [
      { label: tr("tasks.delete.item", { what: label }), icon: I.trash, keys: ["↵"], run: go },
      { label: tr("settings.cancel"), icon: I.x, keys: ["esc"], run: () => undefined },
    ],
  });
}

/** The two presets every date menu offers; anything else is typed. */
function quickDays(): { label: string; sub: string; day: string }[] {
  const td = day0(new Date());
  return [0, 1].map((i) => {
    const d = addDays(td, i);
    return { label: tr(i ? "time.tomorrow" : "time.today"), sub: monthDay(d), day: dkey(d) };
  });
}

/** ⇧D on a subtask: Today, Tomorrow, a typed date, or Clear. */
export function pickSubtaskDate(id: string, sub: string | undefined): void {
  const it = subtaskOf(id, sub);
  if (!it) return;
  const apply = (date: string | null) => {
    const base = subtaskOf(id, sub) ?? it;
    const { date: _, ...rest } = base;
    void writeSubtask(
      id,
      base,
      date ? { ...rest, date } : rest,
      date ? (
        <>
          {trunc(it.text, 28)} → <b>{dayLabel(date)}</b>
        </>
      ) : (
        `${trunc(it.text, 28)} → ${tr("tasks.dateFilter.none")}`
      ),
    );
  };
  openMenu({
    ctx: tr("tasks.subtask.ctx", { title: it.text }),
    placeholder: tr("tasks.when.subtaskDate"),
    items: (q) => {
      const out: MenuItem[] = [],
        k = q ? parseDateOnly(q) : null;
      if (k) out.push({ label: longDate(k), icon: I.enter, keys: ["↵"], run: () => apply(k) });
      quickDays()
        .filter((o) => match(o.label + " " + o.sub, q))
        .forEach((o) =>
          out.push({
            label: o.label,
            sub: o.sub,
            icon: I.cal,
            current: it.date === o.day,
            run: () => apply(o.day),
          }),
        );
      if (subtaskOf(id, sub)?.date && match(`${tr("tasks.when.clear")} clear remove`, q))
        out.push({ label: tr("tasks.when.clear"), icon: I.x, run: () => apply(null) });
      return out;
    },
  });
}

/** S on a hovered subtask: the status menu for that subtask, with the same letters as a task's. */
export function pickSubtaskStatus(id: string, sub: string | undefined): void {
  const p = subtaskStatusMenu(id, sub);
  if (p) openMenu(p);
}

export function subtaskStatusMenu(id: string, sub: string | undefined): MenuSpec | undefined {
  const it = subtaskOf(id, sub);
  if (!it) return;
  return spec({
    ctx: tr("tasks.subtask.ctx", { title: it.text }),
    placeholder: tr("tasks.status.change"),
    numbers: true,
    letters: true,
    items: (q) =>
      STATUSES.map(([s]): [Status, string] => [s, tr(STATUS_KEY[s])])
        .filter(([, label]) => match(label, q))
        .map(([s, label], i) => ({
          label,
          icon: <StatusIcon s={s} />,
          num: i + 1,
          letter: STATUS_LETTERS[s],
          keys: q ? [] : [STATUS_LETTERS[s]],
          current: subtaskStatus(subtaskOf(id, sub) ?? it) === s,
          run: () => {
            const base = subtaskOf(id, sub) ?? it;
            void writeSubtask(
              id,
              base,
              withSubtaskStatus(base, s),
              <>
                {trunc(it.text, 28)} → <b>{label}</b>
              </>,
            );
          },
        })),
  });
}

export function toggleTaskDone(id: string): void {
  const t = getModel().task(id);
  if (t) void act({ kind: "setStatus", ids: [id], status: t.status === "done" ? "todo" : "done" });
}

export function toggleDone(): void {
  if (getUI().picked.length) {
    const { tasks, subs } = pickedRows(),
      all = tasks.every((t) => t.status === "done") && subs.every((x) => x.it.done);
    const status: Status = all ? "todo" : "done";
    flashTasks([...tasks, ...subs.map((x) => x.t)].map((t) => t._id));
    void actBatch(
      [
        ...(tasks.length
          ? [{ kind: "setStatus" as const, ids: tasks.map((t) => t._id), status }]
          : []),
        ...subtaskOps(subs, (it) => withSubtaskStatus(it, status)),
      ],
      tr(all ? "tasks.toast.reopenedMany" : "tasks.toast.doneMany", {
        what: pickedLabel(tasks.length, subs.length),
      }),
    );
    return;
  }
  const ts = selTargets();
  if (!ts.length) {
    toast(getUI().sel ? tr("tasks.note.sessionEmpty") : tr("tasks.note.selectFirst"));
    return;
  }
  const all = ts.every((t) => t.status === "done");
  flashTasks(ts.map((t) => t._id));
  void act(
    { kind: "setStatus", ids: ts.map((t) => t._id), status: all ? "todo" : "done" },
    ts.length === 1 ? (
      <Rich
        text={tr(all ? "tasks.toast.reopenedTask" : "tasks.toast.doneTask")}
        parts={{ title: <b>{trunc(ts[0].title, 32)}</b> }}
      />
    ) : (
      tr(all ? "tasks.toast.reopenedMany" : "tasks.toast.doneMany", {
        what: tr("tasks.count", { count: ts.length }),
      })
    ),
  );
}

export function delSel(): void {
  const ui = getUI(),
    m = getModel();
  if (ui.picked.length) return deletePicked();
  if (!ui.sel) return;
  if (ui.sel.kind === "task") {
    const t = m.task(ui.sel.id);
    if (!t) return;
    void act(
      { kind: "deleteTask", id: t._id },
      <Rich text={tr("tasks.toast.deleted")} parts={{ what: <Id t={t} /> }} />,
    );
    if (ui.detail === t._id) setUI({ detail: null });
  } else {
    const id = ui.sel.id;
    if (!m.session(id)) return;
    closeBlockPop();
    if (getModel().session(id))
      void act({ kind: "deleteSession", id }, tr("tasks.toast.deletedSession"));
  }
  setUI({ sel: null });
}

export function removeFromCalendar(): void {
  const sel = getUI().sel;
  if (!sel) return;
  if (sel.kind === "block") return delSel();
  const t = getModel().task(sel.id);
  if (!t || (!t.day && !t.sessionId)) return;
  void act(
    { kind: "unschedule", id: t._id },
    <Rich text={tr("tasks.toast.offCalendar")} parts={{ id: <Id t={t} /> }} />,
  );
  setUI({ sel: null });
}

/** Sidebar, C and the command menu. The calendar opens on today unless you navigated somewhere else this visit. */
export function goPage(p: "tasks"): void {
  // Workspace has no calendar: every page is the task list.
  void p;
  openTab({ kind: "tasks" });
  closeBlockPop();
  const ui = getUI();
  setUI({ page: "tasks", sel: ui.sel?.kind === "block" ? null : ui.sel, picked: [] });
}

const scrollToTask = (id: string) =>
  afterRender(() => liveQuery(`.row[data-task="${id}"]`)?.scrollIntoView({ block: "nearest" }));

/** Opens a task in a panel on the right, over what you're looking at; Esc or a click outside closes it. */
export function openTaskPanel(t: Task | undefined): void {
  if (!t) return;
  const top = getUI().layers.at(-1);
  if (top?.type === "task" && top.id === t._id) return;
  pushLayer({ kind: "modal", type: "task", id: t._id });
}

export function revealTask(t: Task | undefined): void {
  if (!t) return;
  closeBlockPop();
  openTask(t._id);
}

/** After quick add: show where the new task went without selecting it. Workspace: scrolled to, with no reveal fill (a688). */
export function showCreated(id: string): void {
  const ui = getUI(),
    m = getModel(),
    t = m.task(id);
  if (!t) return;
  if (ui.page === "tasks") {
    const tag = ui.tag && !t.tags.includes(ui.tag) ? null : ui.tag;
    const g = groups(m, { ...ui, tag }).find((x) => x.items.includes(t));
    setUI({
      tag,
      collapsed: g
        ? { ...ui.collapsed, [g.key]: false, ...(g.section ? { [g.section.key]: false } : {}) }
        : ui.collapsed,
      reveal: id,
    });
    scrollToTask(id);
  }
}

export function moveSel(d: number): void {
  closeBlockPop();
  const ui = getUI(),
    m = getModel();
  const ids = flatRows(m, ui);
  if (!ids.length) return;
  const cur = ui.page === "task" ? ui.detail : ui.sel?.kind === "task" ? ui.sel.id : null;
  let i = cur ? ids.indexOf(cur) : -1;
  i = i < 0 ? (d > 0 ? 0 : ids.length - 1) : Math.max(0, Math.min(ids.length - 1, i + d));
  if (ui.page === "task") return openTask(ids[i]);
  setUI({ sel: { kind: "task", id: ids[i] } });
  scrollToTask(ids[i]);
}

export function openSel(): void {
  const ui = getUI();
  if (!ui.sel) return;
  if (ui.sel.kind === "task") return openTask(ui.sel.id);
  openBlockPop(ui.sel.id);
}

/** Opens the selected task in the side panel, over the list or board (Workspace: yoji opened it from Agents and Inbox). */
export function openSelPanel(): void {
  const sel = getUI().sel;
  if (sel?.kind === "task") openTaskPanel(getModel().task(sel.id));
}

/**
 * A rename's callbacks: it's undoable, a save that meets another window's opens the task to ask, and a failed save says
 * so with Retry, since the editor that sent it has closed (the row shows the typed title meanwhile, RowTitle). Retry
 * does what the saver hands it: sends the draft again, or for a title storage couldn't take, tries that title again.
 * The saver uses these too for a rename submitted without its editor (saver.ts release).
 */
export function renameHooks(id: string): SaveHooks {
  return {
    sent: (p) => undoable(p, tr("tasks.toast.renamed")),
    conflict: () => openTask(id),
    failed: (error, retry) =>
      toast(tr("tasks.save.failed", { what: tr("tasks.save.title"), error }), false, "error", {
        label: tr("tasks.save.retry"),
        run: retry,
      }),
  };
}

/**
 * Saves a rename typed over `shown`, the title and revision the editor opened on, through the saver like every title
 * edit. Answers true once the saver holds it as a stored draft, null when it couldn't (the rename dialog keeps its text).
 */
export function renameTitle(id: string, title: string, shown: Shown): Promise<true | null> {
  return Promise.resolve(saveText(id, "title", title, shown, renameHooks(id)) || null);
}

/** A small modal with the whole title to edit; Enter saves, Esc leaves it as it was. */
export function renameTask(t: Task): void {
  // An Undo or Redo of this task is out: no rename opens over what it's about to write (the inline editors turn
  // read-only instead).
  if (isLocked(t._id)) return void toast(tr("tasks.lockedRow"));
  // Opens on what the row shows: this tab's unsaved title, if any, so the rename builds on it, and replaces only that.
  const shown = shownOf(t._id, "title", "rename");
  openMenu({
    ctx: <Id t={t} />,
    placeholder: tr("tasks.taskTitle"),
    rows: [t._id],
    text: { initial: shown.text },
    keep: { id: t._id, slot: "rename" },
    items: (q) =>
      q && q !== shown.text
        ? [
            {
              label: tr("tasks.rename"),
              keys: ["↵"],
              run: () => renameTitle(t._id, q, shown),
            },
          ]
        : [],
  });
}

export function renameSel(): void {
  const ui = getUI();
  if (!ui.sel) return;
  if (ui.sel.kind === "block") return openBlockPop(ui.sel.id, "title");
  const t = getModel().task(ui.sel.id);
  if (t) return renameTask(t);
  openTask(ui.sel.id);
  afterRender(() => {
    const el = liveQuery<HTMLTextAreaElement>(".tp-title");
    if (el) {
      el.focus();
      el.select();
    }
  });
}

/** R over a subtask: edit it in place on its task's page, or open the task and edit it there. */
export function renameSubtask(id: string, sub: string | undefined): void {
  if (!sub) return;
  const here = liveQuery<HTMLElement>(
    `.tp-sub[data-task-id="${id}"][data-sub-id="${sub}"] .subtask-text`,
  );
  if (here) return here.click();
  void import("./Detail").then((d) => d.openSubtask(id, sub, true));
}

export function addToBlock(): void {
  const ui = getUI();
  if (ui.sel?.kind === "block") openBlockPop(ui.sel.id, "add");
  else toast(tr("tasks.note.selectSession"));
}

export const undo = (): void => {
  closeBlockPop();
  void undoData();
};

/** ⇧⌘Z: puts back what the latest Undo took back. */
export const redo = (): void => {
  closeBlockPop();
  void redoData();
};

/* ---------- command menu, display, keys ---------- */

function cmdActions(): MenuItem[] {
  const A: MenuItem[] = [];
  const add = (
    label: string,
    keys: string[],
    fn: () => void,
    icon: ReactNode = null,
    sec = tr("tasks.cmd.actions"),
  ) => A.push({ label, keys, run: fn, icon, sec });
  const selection = tr("tasks.cmd.selection"),
    navigate = tr("tasks.cmd.navigate");
  const ui = getUI(),
    m = getModel();
  if (ui.sel) {
    const b = ui.sel.kind === "block" ? m.session(ui.sel.id) : undefined;
    const bm = !!b && (!!b.title || m.tasksIn(b).length !== 1);
    add(
      tr("tasks.status.change"),
      ["S"],
      () => pick("status"),
      <StatusIcon s="progress" />,
      selection,
    );
    add(tr("tasks.prio.set"), ["P"], () => pick("prio"), <PrioIcon p={2} />, selection);
    add(
      bm ? tr("tasks.cmd.tagSession") : tr("tasks.tags.add"),
      ["L"],
      () => pick("tags"),
      I.hash,
      selection,
    );
    add(
      b ? tr("tasks.cmd.moveSession") : tr("tasks.cmd.schedule"),
      ["H"],
      () => pick("when"),
      I.cal,
      selection,
    );
    if (!bm) add(tr("tasks.owner.set"), ["O"], () => pick("owner"), I.user, selection);
    add(tr("tasks.cmd.length"), ["⇧", "E"], () => pick("len"), I.len, selection);
    add(tr("tasks.cmd.markDone"), ["D"], toggleDone, <StatusIcon s="done" />, selection);
    if (b) add(tr("tasks.cmd.addToSession"), ["A"], addToBlock, I.plus, selection);
    add(tr("tasks.cmd.rename"), ["R"], renameSel, I.pencil, selection);
    add(tr("settings.delete"), ["⌘", "⌫"], delSel, I.x, selection);
  }
  add(tr("tasks.cmd.goTasks"), ["T"], () => goPage("tasks"), I.list, navigate);
  m.tagNames.forEach((k) =>
    add(
      tr("tasks.cmd.showTag", { tag: k }),
      [],
      () => {
        setUI({ tag: k });
        goPage("tasks");
      },
      <Dot c={m.tagColor(k)} />,
      navigate,
    ),
  );
  add(
    tr(ui.group === "when" ? "tasks.cmd.groupByStatus" : "tasks.cmd.groupByWhen"),
    [],
    () => setUI((s) => ({ group: s.group === "when" ? "status" : "when" })),
    I.sliders,
  );
  add(tr("tasks.cmd.keys"), ["?"], showKeys, I.keyb);
  add(tr("tasks.cmd.undo"), ["⌘", "Z"], undo, I.undo);
  return A;
}

export function openCmdk(): void {
  const ui = getUI(),
    m = getModel();
  const t = ui.sel?.kind === "task" ? m.task(ui.sel.id) : undefined,
    b = ui.sel?.kind === "block" ? m.session(ui.sel.id) : undefined;
  const ctx = t ? (
    <>
      <Id t={t} /> {t.title}
    </>
  ) : b ? (
    m.sessionName(b)
  ) : undefined;
  const acts = cmdActions();
  const places: [Key, Key][] = [["tasks.cmd.goTasks", "tasks.title"]];
  const chips = places.flatMap(([from, label]) =>
    acts.filter((o) => o.label === tr(from)).map((o) => ({ ...o, label: tr(label) })),
  );
  const first = acts.filter((o) => o.sec === tr("tasks.cmd.selection"));
  openMenu({
    ctx,
    placeholder: tr("tasks.cmd.search"),
    width: 560,
    search: true,
    chips,
    items: (q) => {
      if (!q) return first;
      const a = acts.filter((o) => match(o.label, q));
      const mm = getModel();
      const ts = mm.tasks
        .filter((x) => x.status !== "canceled" && match(`${x.title} ${idOf(x)}`, q))
        .slice(0, 6)
        .map((x): MenuItem => ({
          label: x.title,
          icon: <StatusIcon s={x.status} />,
          sub: (
            <>
              <Id t={x} />
              {mm.whenLabel(x) ? " · " + mm.whenLabel(x) : ""}
            </>
          ),
          sec: tr("tasks.title"),
          run: () => revealTask(getModel().task(x._id)),
        }));
      return [...ts, ...a];
    },
  });
}

export function openDisplay(anchor?: DOMRect): void {
  const top = getUI().layers.at(-1);
  if (top?.type === "display") return void closeTop();
  closeBlockPop();
  const r = anchor ?? liveQuery(".vh .dispbtn")?.getBoundingClientRect();
  pushLayer({
    kind: "popover",
    type: "display",
    right: r ? Math.max(8, window.innerWidth - r.right) : 16,
    top: r ? r.bottom + 6 : 60,
  });
}

export function toggleLayout(): void {
  if (getUI().page !== "tasks") goPage("tasks");
  setUI((s) => ({ layout: s.layout === "list" ? "board" : "list" }));
}

/** The Tags sheet: create, rename, recolour, reorder and delete tags. */
export function manageTags(): void {
  closeBlockPop();
  pushLayer({ kind: "modal", type: "tags" });
}

/** How "Recently removed" names a trashed copy: a task by its number and title, a project or tag by its name. */
const trashLabel = (x: TrashEntry): string =>
  x.table === "tasks" && x.num !== null ? `${idOf({ num: x.num })} ${x.name}` : x.name;

/**
 * Whether this tab keeps unsaved text typed into a removed task (saver.ts keeps it however the task went), which its
 * Restore brings back.
 */
const typed = (x: TrashEntry): boolean =>
  x.table === "tasks" &&
  x.kind !== "replaced" &&
  (hasLocal(x.id) ||
    (["title", "notes"] as const).some((f) => {
      const d = draftOf(x.id, f);
      return !!d && !d.invalid;
    }));

/** One query's pages of the trash, as far as they've been read. */
interface TrashPages {
  items: TrashEntry[];
  more: boolean;
  loading: boolean;
  failed?: string;
}

/**
 * "Recently removed" (Display): the trash, newest first, a page at a time; typing searches the whole trash on the
 * server, and picking a row restores it. The way back that doesn't rest on a toast. It opens at once and fills in as
 * pages come, so an answer that comes late never opens it over something else or takes a key meant for it. Each
 * query's answers fill only that query's rows, so a late one never replaces a newer search.
 */
export function openTrash(): void {
  if (getUI().layers.at(-1)?.type === "display") closeTop();
  const pages = new Map<string, TrashPages>();
  const listeners = new Set<() => void>();
  let version = 0;
  const changed = () => {
    version++;
    for (const fn of listeners) fn();
  };
  const load = (q: string, more = false) => {
    const cur = pages.get(q);
    if (cur?.loading || (cur && !more)) return;
    pages.set(q, { items: cur?.items ?? [], more: cur?.more ?? false, loading: true });
    changed();
    trashPage(q, more ? cur?.items.at(-1)?.seq : undefined).then(
      (r) => {
        const items = more ? [...(pages.get(q)?.items ?? []), ...r.items] : r.items;
        pages.set(q, { items, more: r.more, loading: false });
        changed();
      },
      (e: unknown) => {
        pages.set(q, {
          items: cur?.items ?? [],
          more: false,
          loading: false,
          failed: errorText(e),
        });
        changed();
      },
    );
  };
  const note = (label: string): MenuItem => ({ label, stay: true, run: () => undefined });
  load("");
  openMenu({
    placeholder: tr("tasks.trash.search"),
    touch: true,
    onQuery: (q) => load(q),
    watch: {
      subscribe: (fn) => (listeners.add(fn), () => void listeners.delete(fn)),
      version: () => version,
    },
    items: (q) => {
      const page = pages.get(q);
      if (!page || (page.loading && !page.items.length)) return [note(tr("tasks.trash.loading"))];
      if (page.failed && !page.items.length) return [note(page.failed)];
      const rows: MenuItem[] = page.items.map((x) => ({
        label: trashLabel(x),
        title:
          x.kind === "replaced"
            ? tr("tasks.trash.replaced", { name: trashLabel(x) })
            : typed(x)
              ? tr("tasks.trash.withDraft", { name: trashLabel(x) })
              : trashLabel(x),
        icon: I.undo,
        sub: tr(
          x.kind === "replaced"
            ? "tasks.trash.restoreVersion"
            : typed(x)
              ? "tasks.trash.restoreDraft"
              : "tasks.trash.restore",
        ),
        run: () => void untrash([{ table: x.table, id: x.id, seq: x.seq }]),
      }));
      if (!rows.length) return [note(q ? tr("shell.cmd.noMatches") : tr("tasks.trash.empty"))];
      if (page.more)
        rows.push({
          label: tr("tasks.trash.more"),
          stay: true,
          run: () => load(q, true),
        });
      return rows;
    },
  });
}

// A refused Redo's toast offers Show, which opens the list its message names.
onOpenRemoved(openTrash);

export function showKeys(): void {
  closeBlockPop();
  pushLayer({ kind: "modal", type: "keys" });
}

export function openQuick(
  status: Status = "todo",
  draft?: QuickDraft,
  project?: string | null,
): void {
  closeBlockPop();
  pushLayer({
    kind: "modal",
    type: "quick",
    status,
    ...(draft ? { draft } : {}),
    ...(project !== undefined ? { project } : {}),
  });
}

/* ---------- session popover ---------- */

export function openBlockPop(id: string, focus?: "title" | "add"): void {
  if (draftOpen(id)) return;
  closeBlockPop();
  if (!getModel().session(id)) return;
  setUI({ sel: { kind: "block", id } });
  pushLayer({ kind: "popover", type: "bpop", id, focus });
}

export function closeBlockPop(): void {
  const l = getUI().layers.find((x) => x.type === "bpop");
  if (l) removeLayer(l.key);
}

/** Sessions newBlock made whose popover is still open: true once dragged, resized or retimed. */
const drafts = new Map<string, boolean>();

/** Whether the open popover is on `id`, a session newBlock just made; dragging or clicking it keeps the popover open. */
export const draftOpen = (id: string): boolean =>
  drafts.has(id) && getUI().layers.some((l) => l.type === "bpop" && l.id === id);

/** Marks a new session as shaped by hand, so closing its popover keeps it even untitled and empty. */
export function touchDraft(id: string): void {
  if (drafts.has(id)) drafts.set(id, true);
}

// Closing the popover on an untitled session with no tasks removes the session, unless it's a new one you dragged or retimed.
// A draft that stays is kept, which is when it first goes to Google.
onLayerClose((l) => {
  if (l.type !== "bpop") return;
  const touched = drafts.get(l.id);
  drafts.delete(l.id);
  const m = getModel(),
    b = m.session(l.id);
  if (!b) return;
  if (!touched && !b.title && m.tasksIn(b).length === 0) {
    void run({ kind: "deleteSession", id: b._id }).catch(() => undefined);
    if (getUI().sel?.id === b._id) setUI({ sel: null });
  } else if (b.draft) void run({ kind: "keepSession", id: b._id }).catch(() => undefined);
});

/* ---------- selection, bulk edits and ordering ---------- */

/** Briefly highlights tasks that just changed with a pulse on each row. */
export function flashTasks(ids: string[]): void {
  afterRender(() => {
    for (const id of ids)
      for (const el of document.querySelectorAll<HTMLElement>(`[data-task="${id}"]`))
        el.animate(
          [
            { boxShadow: "inset 0 0 0 999px var(--surface-selected)" },
            { boxShadow: "inset 0 0 0 999px transparent" },
          ],
          { duration: DUR.long, easing: easeCss(EASE.enter) },
        );
  });
}

/** Click on a task: plain opens it, ⌘ toggles it into the selection, ⇧ picks a range. */
export function clickTask(
  e: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean },
  id: string,
): void {
  if (e.metaKey || e.ctrlKey) return togglePick(id);
  if (e.shiftKey) return rangePick(id);
  setUI({ sel: { kind: "task", id }, picked: [], pickAnchor: null });
  openTask(id);
}

const picksOf = (ui: UI): Picks => ({ picked: ui.picked, anchor: ui.pickAnchor });
/** Sets the picks and, when `focus` is a task row, moves the focus there; a subtask row leaves the focus where it is. */
const setPicks = (s: Picks, focus: string | null): void =>
  setUI({
    picked: s.picked,
    pickAnchor: s.anchor,
    ...(focus && isTaskKey(focus) ? { sel: { kind: "task" as const, id: focus } } : {}),
  });

/** A row's checkbox, ⌘-click or X: picks or unpicks one row (a task id or a subtask's row key), the focused task by default. */
export function togglePick(key?: string): void {
  const ui = getUI();
  const target = key ?? (ui.sel?.kind === "task" ? ui.sel.id : null);
  if (target) setPicks(toggleRow(picksOf(ui), target), target);
}

/** ⇧-click: picks every row shown from the anchor, or from the focused task when nothing is picked yet. */
export function rangePick(key: string): void {
  const ui = getUI(),
    m = getModel();
  const rows = ui.layout === "list" ? listRows(m, ui) : flatRows(m, ui);
  setPicks(
    rangeTo(
      ui.picked.length ? picksOf(ui) : NO_PICKS,
      rows,
      key,
      ui.sel?.kind === "task" ? ui.sel.id : null,
    ),
    key,
  );
}

/** ⇧↑ / ⇧↓: grows or shrinks the picked run from the focused task. */
export function extendPick(dir: 1 | -1): void {
  const ui = getUI();
  if (ui.page !== "tasks") return;
  const r = extend(
    picksOf(ui),
    flatRows(getModel(), ui),
    ui.sel?.kind === "task" ? ui.sel.id : null,
    dir,
  );
  setPicks(r.picks, r.focus);
  if (r.focus) scrollToTask(r.focus);
}

export const clearPicks = (): void => setUI({ picked: [], pickAnchor: null });

/** ⌘A: every task shown, not their subtask rows. */
export function pickAll(): void {
  const ui = getUI();
  if (ui.page !== "tasks") return;
  const s = selectAll(flatRows(getModel(), ui));
  if (s.picked.length) setPicks(s, s.anchor);
}

/** Moves tasks into a group: changes status, priority or first tag to match it. */
export function moveToGroup(ts: Task[], target: GroupTarget, label: string): void {
  const ops = moveToGroupOps(ts, target);
  if (!ops.length) return;
  void actMany(
    ops,
    <>
      {ts.length === 1 ? <b>{trunc(ts[0].title, 30)}</b> : tr("tasks.count", { count: ts.length })}{" "}
      → {label}
    </>,
  );
  flashTasks(ts.map((t) => t._id));
}

/** Drops a task before another one (or at the end of a group), switching to manual order. */
export function reorder(
  id: string,
  beforeId: string | null,
  group: { items: Task[]; target?: GroupTarget; name: string },
): void {
  const m = getModel(),
    t = m.task(id);
  if (!t || id === beforeId) return;
  const ui = getUI();
  if (ui.order === "manual") {
    void actMany(reorderOps(t, beforeId, group));
    flashTasks([id]);
    return;
  }
  const ranks = new Map<string, number>();
  for (const g of groups(m, ui))
    g.items.forEach((x, i) => ranks.has(x._id) || ranks.set(x._id, (i + 1) * 1024));
  const fixed: Op[] = [...ranks]
    .filter(([tid, rank]) => tid !== id && m.task(tid)?.rank !== rank)
    .map(([tid, rank]) => ({ kind: "updateTask", id: tid, patch: { rank } }));
  const asShown = {
    ...group,
    items: group.items.map((x) => ({ ...x, rank: ranks.get(x._id) ?? x.rank })),
  };
  setUI({ order: "manual" });
  toast(tr("tasks.toast.manualOrder"));
  void actMany([...fixed, ...reorderOps(t, beforeId, asShown)]);
  flashTasks([id]);
}

export function copyId(withTitle = false): void {
  const ts = selTargets();
  if (!ts.length) return;
  const text = ts
    .map((t) => (withTitle ? `${idOf(t)} ${t.title}` : idOf(t)))
    .join(withTitle ? "\n" : ", ");
  void copyTaskText(text, "selection");
}

export async function copyTaskText(text: string, kind: "selection" | "id" | "link"): Promise<void> {
  let copied = false;
  try {
    copied = await experimental_copyToClipboard({ text });
  } catch {
    // The SDK wrapper can throw before returning a promise on hosts without this API.
  }
  if (!copied) {
    toast(tr("tasks.toast.copyFailed"), false, "error");
    return;
  }
  if (kind === "link") {
    toast(tr("tasks.link.copied"));
    return;
  }
  const preview = kind === "id" ? <span className="id">{text}</span> : <b>{trunc(text, 40)}</b>;
  toast(<Rich text={tr("tasks.toast.copied")} parts={{ text: preview }} />, false, "success");
}

/** Board: ←/→ moves the selection to the next column, ⇧←/→ moves the task itself. */
export function boardStep(d: number, carry: boolean): boolean {
  const ui = getUI();
  if (ui.page !== "tasks" || ui.layout !== "board") return false;
  const gs = groups(getModel(), ui);
  const id = ui.sel?.kind === "task" ? ui.sel.id : null;
  const ci = gs.findIndex((g) => g.items.some((t) => t._id === id));
  if (ci < 0) {
    const first = gs.find((g) => g.items.length)?.items[0];
    if (first) setUI({ sel: { kind: "task", id: first._id } });
    return true;
  }
  const to = gs[Math.max(0, Math.min(gs.length - 1, ci + d))];
  if (!to || to === gs[ci]) return true;
  if (carry) {
    if (to.target) moveToGroup(selTargets(), to.target, to.name);
    return true;
  }
  const row = gs[ci].items.findIndex((t) => t._id === id);
  const next = to.items[Math.min(row, to.items.length - 1)];
  if (next) {
    setUI({ sel: { kind: "task", id: next._id }, picked: [] });
    scrollToTask(next._id);
  }
  return true;
}

export const DATE_FILTERS: [DateFilter, Key][] = [
  ["overdue", "tasks.dateFilter.overdue"],
  ["today", "time.today"],
  ["week", "tasks.dateFilter.week"],
  ["none", "tasks.dateFilter.none"],
];

export function toggleFilter<K extends keyof Filters>(key: K, value: Filters[K][number]): void {
  setUI((s) => {
    const cur = s.filters[key] as Filters[K][number][];
    return {
      filters: {
        ...s.filters,
        [key]: cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value],
      },
    };
  });
}

/** ⇧F: the filter menu. Pick any mix of statuses, priorities, tags and dates. */
export function openFilters(): void {
  if (getUI().page !== "tasks") return;
  const r = liveQuery(".vh .fbtn")?.getBoundingClientRect();
  openMenu({
    ctx: tr("tasks.filter"),
    placeholder: tr("tasks.filter.by"),
    multi: true,
    anchor: r ? { left: r.left, top: r.bottom + 6 } : undefined,
    items: (q) => {
      const f = getUI().filters,
        mm = getModel();
      const out: MenuItem[] = [
        ...STATUSES.map(([s]) => ({
          label: tr(STATUS_KEY[s]),
          sec: tr("tasks.statusLabel"),
          icon: <StatusIcon s={s} />,
          checked: f.status.includes(s),
          run: () => toggleFilter("status", s),
        })),
        ...[1, 2, 3, 4, 0].map((p) => ({
          label: tr(PRIO_KEY[p]),
          sec: tr("tasks.priority"),
          icon: <PrioIcon p={p} />,
          checked: f.prio.includes(p),
          run: () => toggleFilter("prio", p),
        })),
        ...mm.tagNames.map((k) => ({
          label: k,
          sec: tr("tasks.tag"),
          icon: <Dot c={mm.tagColor(k)} />,
          checked: f.tags.includes(k),
          run: () => toggleFilter("tags", k),
        })),
        ...[
          ...mm.projects.map((p) => ({
            id: p._id,
            label: p.name,
            c: p.color as string | undefined,
            icon: p.icon,
          })),
          { id: "", label: tr("tasks.noProject"), c: undefined, icon: undefined },
        ].map((p) => ({
          label: p.label,
          sec: tr("tasks.project"),
          icon: <ProjectIcon c={p.c} icon={p.icon} />,
          checked: (f.projects ?? []).includes(p.id),
          run: () => toggleFilter("projects", p.id),
        })),
        ...DATE_FILTERS.map(([d, label]) => ({
          label: tr(label),
          sec: tr("tasks.when"),
          icon: I.cal,
          checked: f.date.includes(d),
          run: () => toggleFilter("date", d),
        })),
      ];
      return out.filter((o) => match(`${o.sec} ${o.label}`, q));
    },
  });
}

/* ---------- tags ---------- */

type TagResult = { id: string | null; error: string | null };

const checkTagName = (name: string, except?: string): string | null =>
  tagNameError(getModel(), name, except);

/**
 * The end of a tag picker: create the tag typed in the search and `add` it, then a way to the Tags sheet, so tags can be
 * made and managed from where they're used.
 */
function tagPickerExtras(q: string, add: (name: string) => void): MenuItem[] {
  const name = tagSlug(q);
  const out: MenuItem[] = [];
  if (name && !getModel().tagNames.includes(name))
    out.push({
      label: tr("tasks.tag.create", { name }),
      icon: I.plus,
      run: () =>
        void createTag(name).then((r) => (r.error ? toast(r.error, false, "error") : add(name))),
    });
  out.push({
    label: tr("tasks.tags.manage"),
    icon: I.pencil,
    sec: "",
    run: () => {
      closeTop();
      manageTags();
    },
  });
  return out;
}

/** Creates a tag in the next unused color. */
export async function createTag(raw: string): Promise<TagResult> {
  const name = tagSlug(raw),
    error = checkTagName(name);
  if (error) return { id: null, error };
  const color = TAG_COLORS[getModel().tags.length % TAG_COLORS.length];
  return tagAct(
    { kind: "create", name, color },
    <Rich text={tr("tasks.toast.tagCreated")} parts={{ name: <b>{trunc(name, 30)}</b> }} />,
  );
}

/** Renames a tag everywhere it is used, including the current filters. */
export async function renameTag(id: string, raw: string): Promise<TagResult> {
  const g = getModel().tags.find((x) => x._id === id),
    name = tagSlug(raw);
  if (!g || name === g.name) return { id, error: null };
  const error = checkTagName(name, id);
  if (error) return { id, error };
  const r = await tagAct(
    { kind: "update", id, name },
    <Rich
      text={tr("tasks.toast.tagRenamed")}
      parts={{ from: <b>{trunc(g.name, 30)}</b>, to: <b>{trunc(name, 30)}</b> }}
    />,
  );
  if (r.error) return r;
  const ui = getUI(),
    swap = (names: string[]) => names.map((n) => (n === g.name ? name : n));
  setUI({
    tag: ui.tag === g.name ? name : ui.tag,
    filters: { ...ui.filters, tags: swap(ui.filters.tags) },
  });
  return r;
}

export function recolorTag(id: string, color: string): Promise<TagResult> {
  return tagAct({ kind: "update", id, color });
}

/** Deleting a tag removes it from every task and session; the tasks stay. */
export async function deleteTag(id: string): Promise<TagResult> {
  const m = getModel(),
    g = m.tags.find((x) => x._id === id);
  if (!g) return { id: null, error: null };
  const n = m.tasks.filter((t) => t.tags.includes(g.name)).length;
  const r = await tagAct(
    { kind: "remove", id },
    <Rich
      text={n ? tr("tasks.toast.tagDeletedFrom", { count: n }) : tr("tasks.toast.tagDeleted")}
      parts={{ name: <b>{trunc(g.name, 30)}</b> }}
    />,
  );
  if (r.error) return r;
  const ui = getUI();
  setUI({
    tag: ui.tag === g.name ? null : ui.tag,
    filters: { ...ui.filters, tags: ui.filters.tags.filter((n) => n !== g.name) },
  });
  return r;
}

/** Puts a tag before another one (null: last). */
export function moveTag(id: string, beforeId: string | null): Promise<TagResult> {
  return tagAct({ kind: "update", id, order: orderBefore(getModel().tags, id, beforeId) });
}

/* ---------- projects ---------- */

/** Creates a project and returns its id. */
export function createProject(name: string): Promise<string | null> {
  const color = TAG_COLORS[getModel().projects.length % TAG_COLORS.length];
  return projectAct(
    { kind: "create", name, color },
    <Rich text={tr("tasks.toast.projectCreated")} parts={{ name: <b>{trunc(name, 30)}</b> }} />,
  );
}

export function openProject(id: string | null): void {
  openTab(id ? { kind: "project", id } : { kind: "tasks" });
  setUI({ project: id, tag: null, page: "tasks", sel: null, picked: [], detail: null });
}

export function renameProject(id: string, name: string): void {
  const p = getModel().project(id),
    n = name.trim();
  if (!p || !n || n === p.name) return;
  void projectAct({ kind: "update", id, name: n });
}

export function recolorProject(id: string, color: string): void {
  void projectAct({ kind: "update", id, color });
}

export function deleteProject(id: string): void {
  const m = getModel(),
    p = m.project(id);
  if (!p) return;
  const n = m.tasks.filter((t) => t.project === id).length;
  if (getUI().project === id) setUI({ project: null });
  void projectAct(
    { kind: "remove", id },
    <Rich
      text={
        n ? tr("tasks.toast.projectDeletedKept", { count: n }) : tr("tasks.toast.projectDeleted")
      }
      parts={{ name: <b>{trunc(p.name, 30)}</b> }}
    />,
  );
}

/** Drag a project in the sidebar above another one. */
export function moveProject(id: string, beforeId: string | null): void {
  void projectAct({ kind: "update", id, order: orderBefore(getModel().projects, id, beforeId) });
}

export function projectMenu(id: string, rename: () => void): MenuSpec {
  return {
    placeholder: tr("tasks.project.actions"),
    items: (q) =>
      [
        { label: tr("tasks.rename"), icon: I.compose, run: rename },
        { label: tr("tasks.project.delete"), icon: I.x, sec: "", run: () => deleteProject(id) },
      ].filter((o) => match(o.label, q)),
  };
}

// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/TasksView.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// The Tasks view: list or board, with the filter bar, bulk bar, inline rename and drag to reorder.
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type DragEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { dateTone, rowMeta, type RowMeta } from "../../shared/rowMeta";
import { dayLabel, todayKey } from "../../shared/time";
import { idOf, PRIO_KEY, STATUS_KEY, type Task } from "../../shared/types";
import { useT } from "../../shared/i18n/react";
import {
  clearPicks,
  clickTask,
  createProject,
  DATE_FILTERS,
  delSel,
  openDisplay,
  openFilters,
  openMenu,
  openQuick,
  pick,
  pickedRows,
  pickSubtaskDate,
  pickSubtaskOwner,
  projectMenu,
  rangePick,
  renameProject,
  renameTitle,
  reorder,
  toggleDone,
  togglePick,
  writeSubtask,
  type PickKind,
} from "./actions";
import { parseKey, prunePicks, subKey } from "../../shared/selection";
import { Board } from "./Board";
import { Offline, useLoadState } from "./Connection";
import { act, getModel, isLocked, useLocked, useModel } from "./data";
import { openSubtask, subtaskMenu } from "./Detail";
import { newSubtaskId } from "../../shared/ops";
import { Dot, I, OwnerFace, PrioIcon, ProgressRing, ProjectIcon, StatusIcon } from "./icons";
import { useFlip } from "./motion";
import { NO_FILTERS, setUI, useUI, type Display, type UI } from "./store";
import {
  allHidden,
  filterCount,
  groupFolded,
  groups,
  hiddenStatuses,
  OPEN_STATUSES,
  overviewTab,
  projectTabs,
  sectioned,
  subtaskProgress,
  subtaskStatus,
  toggledSubtask,
  type Group,
} from "../../shared/tasksModel";
import {
  cancel,
  edit,
  pendingText,
  release,
  retryField,
  shownOf,
  useDraft,
  useRowText,
  type Shown,
} from "./saver";
import { TitleText } from "./TitleText";
import "./subtasks.css";
import { keyCap, keyText } from "./platform";
import { offsetsOf, tailGap, windowRuns } from "./windowRuns";

export function GroupIconView({ icon }: { icon: Group["icon"] }): ReactElement {
  if ("status" in icon) return <StatusIcon s={icon.status} />;
  if ("prio" in icon) return <PrioIcon p={icon.prio} />;
  if ("tag" in icon) return <Dot c={getModel().tagColor(icon.tag)} />;
  if ("project" in icon)
    return (
      <ProjectIcon
        c={getModel().project(icon.project)?.color}
        icon={getModel().project(icon.project)?.icon}
      />
    );
  if (icon.kind === "all") return <span style={{ color: "var(--icon)" }}>{I.list}</span>;
  if (icon.kind === "over") return <span style={{ color: "var(--orange)" }}>{I.clock}</span>;
  if (icon.kind === "today") return <span style={{ color: "var(--acc)" }}>{I.dotc}</span>;
  return <span style={{ color: "var(--icon)" }}>{I.cal}</span>;
}

/** Hides a group's status from the task views; it moves to the Hidden tray. */
export function HideButton({ g }: { g: Group }): ReactElement | null {
  const t = useT();
  if (!g.hides) return null;
  const s = g.hides;
  return (
    <button
      className="hide"
      aria-label={t("tasks.hideName", { name: g.name })}
      onClick={(e) => {
        e.stopPropagation();
        setUI((u) => ({ hidden: [...u.hidden.filter((x) => x !== s), s] }));
      }}
    >
      {I.eyeOff}
    </button>
  );
}

/** Hidden statuses that still hold tasks here, each one click from coming back. */
export function HiddenTray({ board = false }: { board?: boolean }): ReactElement | null {
  const ui = useUI(),
    m = useModel(),
    t = useT();
  const today = todayKey();
  const hs = useMemo(
    () => hiddenStatuses(m, ui),
    [m, ui.tag, ui.project, ui.pjTab, ui.hidden, ui.filters, today, t],
  );
  if (!hs.length) return null;
  return (
    <div className={board ? "hidden-tray bcol-hidden" : "hidden-tray"}>
      <span className="lbl">{t("tasks.hidden")}</span>
      {hs.map((h) => (
        <button
          key={h.status}
          className="hchip"
          aria-label={t("tasks.showName", { name: h.name })}
          onClick={() => setUI((u) => ({ hidden: u.hidden.filter((x) => x !== h.status) }))}
        >
          <StatusIcon s={h.status} />
          <span>{h.name}</span>
          <span className="n">{h.n}</span>
        </button>
      ))}
    </div>
  );
}

/** A progress ring and "2/5" for a task's subtasks, in a pill sized like the tag. With onToggle, clicking it folds the subtasks away or opens them again. */
export function SubCount({
  t: task,
  open,
  onToggle,
}: {
  t: Task;
  open?: boolean;
  onToggle?: () => void;
}): ReactElement | null {
  const t = useT();
  const p = subtaskProgress(task.checklist);
  if (!p.total) return null;
  const label = t("tasks.subtasks.progress", { done: p.done, count: p.total }),
    cls = `subc ${p.ratio >= 1 ? "all" : ""}`;
  if (!onToggle)
    return (
      <span className={cls} aria-label={label}>
        <ProgressRing ratio={p.ratio} />
        {p.done}/{p.total}
      </span>
    );
  return (
    <button
      type="button"
      className={`${cls} fold ${open ? "" : "shut"}`}
      aria-label={label}
      aria-expanded={open}
      title={open ? t("tasks.subtasks.hide") : t("tasks.subtasks.show")}
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
    >
      <ProgressRing ratio={p.ratio} />
      {p.done}/{p.total}
      <span className="chev">{I.chev}</span>
    </button>
  );
}

/** A row's or card's title: what this tab typed while its save waits or failed (an offline rename keeps showing), else the task's. */
export function RowTitle({ t: task }: { t: Task }) {
  const typed = useDraft(task._id, "title", pendingText);
  return <TitleText title={typed ?? task.title} links />;
}

/**
 * Retry for a row's or card's failed title save, since the rename editor that sent it has closed. It sits beside the
 * title, not inside it, so a long title truncates before it and it stays in reach.
 */
export function TitleRetry({ t: task }: { t: Task }) {
  const t = useT();
  const failed = useDraft(task._id, "title", (d) =>
    pendingText(d) === undefined ? undefined : d?.failed,
  );
  if (failed === undefined) return null;
  const label = t("tasks.save.failed", { what: t("tasks.save.title"), error: failed });
  return (
    <button
      type="button"
      className="btn ti-retry"
      title={label}
      aria-label={`${label} ${t("tasks.save.retry")}`}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        retryField(task._id, "title");
      }}
    >
      {t("tasks.save.retry")}
    </button>
  );
}

/**
 * The inline rename. Every keystroke is stored as a draft (saver.ts `edit`, unsent while editing), so a row removed under
 * it (an undo in another window, a filter) keeps the text. Enter or leaving the field saves it over the revision it
 * opened on, trimmed and only when changed and not blank; Esc puts back what it opened with. Removed without either, it's
 * submitted by the same rules (saver.ts `release`), with Undo, and a blank title stays a draft.
 */
export function TitleEdit({ t: task }: { t: Task }) {
  const t = useT();
  const id = task._id;
  // What it opened on (this tab's unsaved title, if any, so typing builds on it), kept as it was.
  const [opened] = useState(() => ({ ...shownOf(id, "title", "rename") }));
  const [v, setV] = useState(opened.text);
  // What the editor shows, kept in step by the saver: what the save may replace.
  const base = useRef<Shown>(shownOf(id, "title", "rename"));
  const done = useRef(false);
  // An Undo or Redo of this task is out: the editor stays open but takes no typing until it's answered.
  const locked = useLocked(id);
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    const title = v.trim();
    if (save && title && title !== opened.text) void renameTitle(id, title, base.current);
    else cancel(id, "title", opened);
    setUI({ editing: null });
  };
  useEffect(
    () => () => {
      if (!done.current) release(id, "title", opened);
    },
    [id, opened],
  );
  return (
    <input
      className="ti-edit"
      autoFocus
      readOnly={locked}
      value={v}
      aria-label={t("tasks.taskTitle")}
      onFocus={(e) => e.currentTarget.select()}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => {
        setV(e.target.value);
        base.current =
          edit(id, "title", e.target.value, base.current, { editing: true }) ?? base.current;
      }}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") finish(true);
        else if (e.key === "Escape") finish(false);
      }}
    />
  );
}

let dragId: string | null = null;

/** Whether a click in a row landed on what it shows (title, ID, subtask count, chips) rather than the empty space around it, which releases focus instead. */
const onContent = (e: React.MouseEvent): boolean =>
  !!(e.target as Element).closest(".ti, .id, .subc, .meta > *");
/** A click on blank space (a row's empty part, between groups, the header, below the list) releases the focused row; picks stay until Esc or ✕. */
const deselect = () => setUI({ sel: null });

/** The checkbox in a row's left gutter: shows on hover, and on every row while anything is picked. ⇧-click picks a range. */
function PickBox({ k, on }: { k: string; on: boolean }) {
  const t = useT();
  return (
    <span
      className={`pk ${on ? "on" : ""}`}
      role="checkbox"
      aria-checked={on}
      aria-label={on ? t("tasks.unselect") : t("tasks.select")}
      title={`${t("tasks.select")}  X`}
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => {
        e.stopPropagation();
        if (e.shiftKey) rangePick(k);
        else togglePick(k);
      }}
    >
      <i>{on ? I.check : null}</i>
    </span>
  );
}

interface RowProps {
  t: Task;
  /** The key of the group it's in, looked up when a task is dropped on it so the drop sees the group as it is now. */
  gk: string;
  groupOf: (key: string) => Group | undefined;
  D: Display;
  meta: RowMeta;
  sel: boolean;
  picked: boolean;
  picking: boolean;
  editing: boolean;
  open: boolean;
  foldable: boolean;
}

const sameRow = (a: RowProps, b: RowProps): boolean =>
  (Object.keys(a) as (keyof RowProps)[]).every(
    (k) => a[k] === b[k] || (k === "meta" && JSON.stringify(a.meta) === JSON.stringify(b.meta)),
  );

const Row = memo(function Row({
  t: task,
  gk,
  groupOf,
  D,
  meta,
  sel,
  picked,
  picking,
  editing,
  open,
  foldable,
}: RowProps) {
  const t = useT();
  const [drop, setDrop] = useState<"above" | null>(null);
  const actOn = (kind: PickKind) => (e: React.MouseEvent) => {
    e.stopPropagation();
    setUI({ sel: { kind: "task", id: task._id }, picked: [] });
    pick(kind);
  };
  return (
    <div
      className={`row ${sel ? "sel" : ""} ${picked ? "picked" : ""} ${task.status === "done" ? "done" : ""} ${drop ? "drop-above" : ""}`}
      data-task={task._id}
      aria-selected={sel || picked}
      draggable={!editing}
      onDragStart={(e) => {
        dragId = task._id;
        e.dataTransfer.setData("text/yoji-task", task._id);
        e.dataTransfer.effectAllowed = "move";
      }}
      onDragEnd={() => (dragId = null)}
      onDragOver={(e: DragEvent) => {
        if (!dragId || dragId === task._id) return;
        e.preventDefault();
        if (!drop) setDrop("above");
      }}
      onDragLeave={() => setDrop(null)}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setDrop(null);
        const id = e.dataTransfer.getData("text/yoji-task"),
          g = groupOf(gk);
        if (id && g) reorder(id, task._id, g);
      }}
      onClick={(e) =>
        e.metaKey || e.ctrlKey || e.shiftKey || onContent(e) ? clickTask(e, task._id) : deselect()
      }
    >
      <PickBox k={task._id} on={picked} />
      {D.prio ? (
        <span
          className="pr opt-col"
          data-act="prio"
          title={`${t("tasks.priority")}  P`}
          onClick={actOn("prio")}
        >
          {task.priority ? <PrioIcon p={task.priority} /> : null}
        </span>
      ) : null}
      {D.id ? <span className="id dim opt-col">{idOf(task)}</span> : null}
      <span data-act="status" title={`${t("tasks.statusLabel")}  S`} onClick={actOn("status")}>
        <StatusIcon s={task.status} />
      </span>
      <span className="tcell">
        {editing ? (
          <TitleEdit t={task} />
        ) : (
          <span
            className="ti"
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || !sel || picking) return;
              e.stopPropagation();
              setUI({ editing: task._id });
            }}
          >
            <RowTitle t={task} />
          </span>
        )}
        {editing ? null : <TitleRetry t={task} />}
        {editing ? null : (
          <SubCount
            t={task}
            open={open}
            onToggle={
              foldable
                ? () => setUI((s) => ({ folded: { ...s.folded, [task._id]: !s.folded[task._id] } }))
                : undefined
            }
          />
        )}
        {editing ? null : (
          <button
            type="button"
            className="sub-add"
            title={t("tasks.subtask.add")}
            aria-label={t("tasks.subtask.add")}
            onClick={(e) => {
              e.stopPropagation();
              setAddingSub(task._id);
            }}
          >
            {I.plus}
          </button>
        )}
      </span>
      <span className="meta">
        {meta.project ? (
          <span className="pj">
            <ProjectIcon c={meta.project.color} icon={meta.project.icon} />
            {meta.project.name}
          </span>
        ) : null}
        {meta.length ? <span className="len">{meta.length}</span> : null}
        {meta.due ? (
          <span className={`due ${meta.due.tone}`}>
            {meta.due.tone === "late" ? I.calX : I.cal}
            {meta.due.label}
          </span>
        ) : null}
        {meta.when ? (
          <span
            className={`when ${meta.when.tone}`}
            data-act="when"
            title={keyText(`${t("tasks.schedule")}  ⇧D`)}
            onClick={actOn("when")}
          >
            {meta.when.tone === "late" ? I.calX : I.cal}
            {meta.when.label}
          </span>
        ) : null}
        {meta.tag ? (
          <span className="tag">
            <Dot c={meta.tag.color} />
            {meta.tag.name}
            {meta.tag.more ? ` +${meta.tag.more}` : ""}
          </span>
        ) : null}
        {task.owner ? (
          <span
            className="owner"
            data-act="owner"
            title={`${t("tasks.ownerName", { name: task.owner.name })}  O`}
            onClick={actOn("owner")}
          >
            <OwnerFace o={task.owner} />
          </span>
        ) : null}
      </span>
    </div>
  );
}, sameRow);

let addingSub: string | null = null;
const addingSubListeners = new Set<() => void>();
const setAddingSub = (id: string | null) => {
  addingSub = id;
  addingSubListeners.forEach((l) => l());
};
const useAddingSub = () =>
  useSyncExternalStore(
    (l) => (addingSubListeners.add(l), () => addingSubListeners.delete(l)),
    () => addingSub,
  );

/** The inline field under a task's subtasks, opened from the row's hover plus. Enter adds and stays open for the next one. */
export function SubAdd({ t: task, D }: { t: Task; D: Display }) {
  const t = useT();
  // The same new-subtask text as the task page's add field: kept as typed, read-only while the row is busy (saver.ts).
  const row = useRowText(task._id, "subtask");
  const text = row.kept?.text ?? "";
  const add = () => {
    const v = text.trim();
    if (!v) return setAddingSub(null);
    // Busy, it stays kept for when the row is free.
    if (isLocked(task._id)) return;
    // Stored until the write is confirmed; a failed one puts it back (saver.ts sendLocal).
    row.send(
      act({
        kind: "updateTask",
        id: task._id,
        patch: { subtasks: [{ add: { id: newSubtaskId(), text: v, done: false } }] },
      }),
    );
  };
  return (
    <div
      className={`row subrow sub-adding ${task.checklist.length ? "" : "first"} last`}
      onClick={(e) => e.stopPropagation()}
    >
      {D.prio ? <span className="opt-col" /> : null}
      {D.id ? <span className="opt-col" /> : null}
      <span className="tree" aria-hidden="true" />
      <span className="tcell">
        <span className="subck">{I.plus}</span>
        <input
          autoFocus
          className="ti-edit"
          aria-label={t("tasks.subtask.title")}
          placeholder={t("tasks.subtask.addHint")}
          readOnly={row.busy}
          value={text}
          onChange={(e) => row.keep({ text: e.target.value })}
          onBlur={() => {
            // Text this page didn't type here (another tab's, or put back after a failed add) waits for Enter.
            if (text.trim() && !row.kept?.held) add();
            setAddingSub(null);
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") add();
            if (e.key === "Escape") {
              row.drop();
              setAddingSub(null);
            }
          }}
        />
      </span>
      <span className="meta" />
    </div>
  );
}

/** The subtask being dragged to a new place under its task. */
/** The subtask being dragged: its task, and its own id, so the drop moves that subtask wherever it is by then. */
let subDrag: { id: string; sub: string } | null = null;

/** A subtask nested under its task, joined to it by a tree line; drag it up or down among its siblings. */
export const SubRow = memo(function SubRow({
  t: task,
  i,
  last,
  picked,
  D,
  today,
}: {
  t: Task;
  i: number;
  last: boolean;
  picked: boolean;
  D: Display;
  today: string;
}) {
  const t = useT();
  const it = task.checklist[i]!,
    key = subKey(task._id, it.id, i);
  const [drop, setDrop] = useState<"above" | "below" | null>(null);
  const toggle = () => void writeSubtask(task._id, it, toggledSubtask(it));
  const slot = (e: DragEvent) => {
    const r = e.currentTarget.getBoundingClientRect(),
      above = e.clientY < r.top + r.height / 2,
      to = above ? i : i + 1,
      from = subDrag ? task.checklist.findIndex((x) => x.id === subDrag!.sub) : -1;
    return {
      to,
      side:
        from < 0 || to === from || to === from + 1
          ? null
          : above
            ? ("above" as const)
            : ("below" as const),
    };
  };
  return (
    <div
      className={`row subrow ${picked ? "picked" : ""} ${it.done ? "done" : ""} ${i === 0 ? "first" : ""} ${last ? "last" : ""} ${drop ? `drop-${drop}` : ""}`}
      data-flip={key}
      data-subtask={key}
      draggable={!!it.id}
      onDragStart={(e) => {
        e.stopPropagation();
        if (!it.id) return;
        subDrag = { id: task._id, sub: it.id };
        e.dataTransfer.setData("text/yoji-subtask", key);
        e.dataTransfer.effectAllowed = "move";
      }}
      onDragEnd={() => (subDrag = null)}
      onDragOver={(e: DragEvent) => {
        if (subDrag?.id !== task._id) return;
        e.preventDefault();
        e.stopPropagation();
        const { side } = slot(e);
        if (side !== drop) setDrop(side);
      }}
      onDragLeave={() => setDrop(null)}
      onDrop={(e) => {
        if (subDrag?.id !== task._id) return;
        e.preventDefault();
        e.stopPropagation();
        setDrop(null);
        const { to, side } = slot(e),
          sub = subDrag.sub;
        subDrag = null;
        // Before the subtask shown below the drop line now (none: the end); the dragged one goes by its id.
        if (side)
          void act({
            kind: "updateTask",
            id: task._id,
            patch: {
              subtasks: [{ id: sub, move: true, before: task.checklist[to]?.id ?? null }],
            },
          });
      }}
      aria-selected={picked}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey) return togglePick(key);
        if (e.shiftKey) return rangePick(key);
        if (onContent(e)) openSubtask(task._id, it.id);
        else deselect();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        openMenu(subtaskMenu(task, it, () => openSubtask(task._id, it.id, true)));
      }}
    >
      <PickBox k={key} on={picked} />
      {D.prio ? <span className="opt-col" /> : null}
      {D.id ? <span className="opt-col" /> : null}
      <span className="tree" aria-hidden="true" />
      <span className="tcell">
        <button
          type="button"
          role="checkbox"
          aria-checked={it.done}
          aria-label={t(it.done ? "tasks.subtask.reopen" : "tasks.subtask.complete", {
            title: it.text,
          })}
          className="subck"
          onClick={(e) => {
            e.stopPropagation();
            toggle();
          }}
        >
          <StatusIcon s={subtaskStatus(it)} />
        </button>
        <span className="ti">{it.text}</span>
      </span>
      <span className="meta">
        {it.date ? (
          <span
            className={`when ${it.done ? "" : dateTone(it.date, today)}`}
            data-act="when"
            title={keyText(`${t("tasks.date")}  ⇧D`)}
            onClick={(e) => {
              e.stopPropagation();
              pickSubtaskDate(task._id, it.id);
            }}
          >
            {!it.done && it.date < today ? I.calX : I.cal}
            {dayLabel(it.date)}
          </span>
        ) : null}
        {it.owner ? (
          <span
            className="owner"
            data-act="owner"
            title={`${t("tasks.ownerName", { name: it.owner.name })}  O`}
            onClick={(e) => {
              e.stopPropagation();
              pickSubtaskOwner(task._id, it.id);
            }}
          >
            <OwnerFace o={it.owner} />
          </span>
        ) : null}
      </span>
    </div>
  );
});

function GroupBlock({ g, folded, children }: { g: Group; folded: boolean; children: ReactNode }) {
  const t = useT();
  return (
    <div
      className={`grp ${folded ? "collapsed" : ""}`}
      onDragOver={(e) => {
        if (!dragId || !g.target) return;
        e.preventDefault();
      }}
      onDrop={(e) => {
        const id = e.dataTransfer.getData("text/yoji-task");
        if (id) reorder(id, null, g);
      }}
    >
      <div
        className="gh"
        onClick={() =>
          setUI((s) => ({ collapsed: { ...s.collapsed, [g.key]: !groupFolded(s.collapsed, g) } }))
        }
      >
        <span className="chev">{I.chev}</span>
        <GroupIconView icon={g.icon} />
        <span>{g.name}</span>
        <span className="n">{g.items.length}</span>
        {g.status ? (
          <button
            className="add"
            aria-label={t("tasks.newTaskIn", { name: g.name })}
            title={`${t("tasks.newTask")}  N`}
            onClick={(e) => {
              e.stopPropagation();
              openQuick(g.status, undefined, g.section?.project);
            }}
          >
            {I.plus}
          </button>
        ) : null}
        <HideButton g={g} />
      </div>
      <div className="rows" data-g={g.key}>
        <div>
          {g.items.length ? children : <div className="list-empty">{t("tasks.noTasks")}</div>}
        </div>
      </div>
    </div>
  );
}

/** A project's status groups on the overview's All tab, under a header that folds them together. */
function ProjectSection({
  section,
  gs,
  children,
}: {
  section: NonNullable<Group["section"]>;
  gs: Group[];
  children: ReactNode;
}) {
  const ui = useUI(),
    m = useModel(),
    t = useT(),
    p = m.project(section.project),
    shut = !!ui.collapsed[section.key];
  const open = gs.reduce(
    (n, g) => n + (g.status && OPEN_STATUSES.includes(g.status) ? g.items.length : 0),
    0,
  );
  return (
    <div className={`psec ${shut ? "collapsed" : ""}`}>
      <div
        className="pgh"
        onClick={() =>
          setUI((s) => ({
            collapsed: { ...s.collapsed, [section.key]: !s.collapsed[section.key] },
          }))
        }
      >
        <span className="chev">{I.chev}</span>
        <ProjectIcon c={p?.color} icon={p?.icon} size={16} />
        <span className="pgname" title={p?.name}>
          {p?.name ?? t("tasks.noProject")}
        </span>
        {open ? <span className="n">{open}</span> : null}
      </div>
      {shut ? null : children}
    </div>
  );
}

/** The list's groups, with each run of one project's groups gathered into its section. */
function GroupList({ gs, block }: { gs: Group[]; block: (g: Group) => ReactElement }) {
  const out: ReactElement[] = [];
  for (let i = 0; i < gs.length;) {
    const section = gs[i].section;
    let j = i + 1;
    while (section && j < gs.length && gs[j].section?.key === section.key) j++;
    out.push(
      section ? (
        <ProjectSection key={section.key} section={section} gs={gs.slice(i, j)}>
          {gs.slice(i, j).map(block)}
        </ProjectSection>
      ) : (
        block(gs[i])
      ),
    );
    i = j;
  }
  return <>{out}</>;
}

/** One line of a group's list: a task, one of its subtasks, or the field adding a subtask under it. */
interface Line {
  key: string;
  t: Task;
  sub?: number;
  last?: boolean;
  add?: true;
}

/** A group's lines in order: each task, then its subtasks while they show, then the add field under the task you're adding to. */
function linesOf(g: Group, ui: Pick<UI, "showSubtasks" | "folded">, adding: string | null): Line[] {
  const out: Line[] = [];
  for (const t of g.items) {
    out.push({ key: t._id, t });
    if ((ui.showSubtasks && !ui.folded[t._id]) || adding === t._id)
      t.checklist.forEach((x, i) =>
        out.push({
          key: subKey(t._id, x.id, i),
          t,
          sub: i,
          last: adding !== t._id && i === t.checklist.length - 1,
        }),
      );
    if (adding === t._id) out.push({ key: `+${t._id}`, t, add: true });
  }
  return out;
}

/** Space taken by a group's header and margins until its rows, before it's been measured. */
const GAP = 36;

/** Measured row heights (per density) and group gaps, kept across visits so coming back to Tasks draws right the first time. */
const rowSizes = new Map<string, Map<string, number>>(),
  groupGaps = new Map<string, number>();

/** Where the list is scrolled and how tall it shows, updated once the view has moved half a screen from the last one so a scroll doesn't redraw every frame. */
function useScrollWindow(el: HTMLElement | null): { top: number; h: number } {
  const [view, setView] = useState(() => ({
    top: 0,
    h: typeof window === "undefined" ? 900 : window.innerHeight,
  }));
  useLayoutEffect(() => {
    if (!el) return;
    const sync = () => {
      const top = el.scrollTop,
        h = el.clientHeight || window.innerHeight;
      setView((v) => (Math.abs(top - v.top) > v.h / 2 || h !== v.h ? { top, h } : v));
    };
    sync();
    el.addEventListener("scroll", sync, { passive: true });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
    ro?.observe(el);
    return () => {
      el.removeEventListener("scroll", sync);
      ro?.disconnect();
    };
  }, [el]);
  return view;
}

/** Keeps a task's object while its content is unchanged, so a fresh snapshot from the server doesn't redraw every row. */
function useKept(): (t: Task) => Task {
  const kept = useRef(new Map<string, { src: Task; out: Task }>());
  return (t) => {
    const k = kept.current.get(t._id);
    if (k?.src === t) return k.out;
    const out = k && JSON.stringify(k.out) === JSON.stringify(t) ? k.out : t;
    kept.current.set(t._id, { src: t, out });
    return out;
  };
}

/**
 * A project's name, typed in place: Enter or leaving the field keeps it, Escape drops it. Workspace: yoji's Sidebar
 * NameInput, since the sidebar is cut and projects are made and renamed here.
 */
function NameInput({
  initial,
  onDone,
}: {
  initial: string;
  onDone: (name: string | null) => void;
}): ReactElement {
  const t = useT();
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (v: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(v);
  };
  return (
    <input
      ref={ref}
      className="pj-input"
      defaultValue={initial}
      placeholder={t("tasks.project.name")}
      aria-label={t("tasks.project.name")}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") finish(e.currentTarget.value);
        if (e.key === "Escape") finish(null);
      }}
      onBlur={(e) => finish(e.currentTarget.value)}
    />
  );
}

/** The open project's name in the header, with its actions behind ⋯ (Workspace: yoji had them in its sidebar). */
function ProjectCrumb({ id }: { id: string }): ReactElement | null {
  const m = useModel(),
    t = useT(),
    p = m.project(id);
  const [renaming, setRenaming] = useState(false);
  if (!p) return null;
  return (
    <span className="crumb-cur">
      <ProjectIcon c={p.color} icon={p.icon} size={16} />
      {renaming ? (
        <NameInput
          initial={p.name}
          onDone={(v) => {
            setRenaming(false);
            if (v) renameProject(p._id, v);
          }}
        />
      ) : (
        <span onDoubleClick={() => setRenaming(true)}>{p.name}</span>
      )}
      <button
        className="pj-more"
        aria-label={t("tasks.project.actionsFor", { name: p.name })}
        title={t("tasks.project.actions")}
        onClick={() => openMenu(projectMenu(p._id, () => setRenaming(true)))}
      >
        {I.dots}
      </button>
    </span>
  );
}

/**
 * All and each project above the Tasks overview. The pick is remembered across launches. Workspace: yoji managed
 * projects in its sidebar, which is cut, so they're made, renamed and deleted here: New project at the end, and the
 * open project's actions behind its ⋯ (or a right-click or double-click on any project). Like yoji's, the row shows
 * only once a project exists; until then the view header's + starts the first one here (`adding`).
 */
function ProjectTabs({ adding, setAdding }: { adding: boolean; setAdding: (on: boolean) => void }) {
  const ui = useUI(),
    m = useModel(),
    t = useT(),
    on = overviewTab(m, ui);
  const [renaming, setRenaming] = useState<string | null>(null);
  return (
    <div className="pjtabs" role="tablist" aria-label={t("tasks.projects")}>
      {projectTabs(m).map((tab) => {
        const p = m.project(tab.id);
        if (p && renaming === p._id)
          return (
            <span key={p._id} className="pjtab on editing">
              <ProjectIcon c={p.color} icon={p.icon} />
              <NameInput
                initial={p.name}
                onDone={(v) => {
                  setRenaming(null);
                  if (v) renameProject(p._id, v);
                }}
              />
            </span>
          );
        return (
          <Fragment key={tab.id ?? "all"}>
            <button
              role="tab"
              aria-selected={on === tab.id}
              className={`pjtab ${on === tab.id ? "on" : ""}`}
              onClick={() => setUI({ pjTab: tab.id, sel: null, picked: [] })}
              onDoubleClick={p ? () => setRenaming(p._id) : undefined}
              onContextMenu={
                p
                  ? (e) => {
                      e.preventDefault();
                      openMenu(projectMenu(p._id, () => setRenaming(p._id)));
                    }
                  : undefined
              }
            >
              {p ? (
                <ProjectIcon c={p.color} icon={p.icon} />
              ) : (
                <span className="pjall">{I.list}</span>
              )}
              <span className="pjname" title={tab.name}>
                {tab.name}
              </span>
            </button>
            {p && on === p._id ? (
              <button
                className="pj-more"
                aria-label={t("tasks.project.actionsFor", { name: p.name })}
                title={t("tasks.project.actions")}
                onClick={() => openMenu(projectMenu(p._id, () => setRenaming(p._id)))}
              >
                {I.dots}
              </button>
            ) : null}
          </Fragment>
        );
      })}
      {adding ? (
        <span className="pjtab on editing">
          <ProjectIcon />
          <NameInput
            initial=""
            onDone={(v) => {
              setAdding(false);
              if (v?.trim())
                void createProject(v.trim()).then(
                  (id) => id && setUI({ pjTab: id, sel: null, picked: [] }),
                );
            }}
          />
        </span>
      ) : (
        <button
          className="pjtab pj-new"
          aria-label={t("tasks.project.new")}
          title={t("tasks.project.new")}
          onClick={() => setAdding(true)}
        >
          {I.plus}
        </button>
      )}
    </div>
  );
}

function FilterBar() {
  const ui = useUI(),
    m = useModel(),
    t = useT(),
    f = ui.filters;
  const chips: { key: string; label: ReactElement; clear: () => void }[] = [];
  const add = (key: string, prefix: string, vals: string[], clear: () => void) =>
    vals.length &&
    chips.push({
      key,
      label: (
        <>
          <span className="fk">{prefix}</span>
          <span className="fv">{vals.join(", ")}</span>
        </>
      ),
      clear,
    });
  add(
    "status",
    t("tasks.statusLabel"),
    f.status.map((s) => t(STATUS_KEY[s])),
    () => setUI((s) => ({ filters: { ...s.filters, status: [] } })),
  );
  add(
    "prio",
    t("tasks.priority"),
    f.prio.map((p) => t(PRIO_KEY[p])),
    () => setUI((s) => ({ filters: { ...s.filters, prio: [] } })),
  );
  add("tags", t("tasks.tag"), f.tags, () =>
    setUI((s) => ({ filters: { ...s.filters, tags: [] } })),
  );
  add(
    "projects",
    t("tasks.project"),
    (f.projects ?? []).map((id) => m.project(id)?.name ?? t("tasks.noProject")),
    () => setUI((s) => ({ filters: { ...s.filters, projects: [] } })),
  );
  add(
    "date",
    t("tasks.when"),
    f.date.map((d) => t(DATE_FILTERS.find(([k]) => k === d)![1])),
    () => setUI((s) => ({ filters: { ...s.filters, date: [] } })),
  );
  if (ui.tag)
    chips.unshift({
      key: "side-tag",
      label: (
        <>
          <span className="fk">{t("tasks.tag")}</span>
          <span className="fv">
            <Dot c={m.tagColor(ui.tag)} /> {ui.tag}
          </span>
        </>
      ),
      clear: () => setUI({ tag: null }),
    });
  if (!chips.length) return null;
  return (
    <div className="fbar">
      {chips.map((c) => (
        <span key={c.key} className="fchip">
          <button className="fbody" title={`${t("tasks.filter.edit")}  F`} onClick={openFilters}>
            {c.label}
          </button>
          <button className="fx" aria-label={t("tasks.filter.remove")} onClick={c.clear}>
            {I.x}
          </button>
        </span>
      ))}
      <button className="fadd" title={`${t("tasks.filter.add")}  F`} onClick={openFilters}>
        {I.plus}
      </button>
      <span className="sp" />
      <button className="linkbtn" onClick={() => setUI({ filters: NO_FILTERS, tag: null })}>
        {t("tasks.filter.clear")}
      </button>
    </div>
  );
}

/** Floats over the list while rows are picked: the count, then each bulk action with its key. Every action is one undoable step. */
function BulkBar() {
  const ui = useUI(),
    m = useModel(),
    t = useT();
  if (!ui.picked.length) return null;
  const noTasks = !pickedRows(ui, m).tasks.length;
  const b = (
    label: string,
    keys: string[],
    run: () => void,
    o: { danger?: boolean; off?: string } = {},
  ) => (
    <button className={o.danger ? "danger" : ""} disabled={!!o.off} title={o.off} onClick={run}>
      {label}
      {keys.map((k) => (
        <kbd key={k}>{keyCap(k)}</kbd>
      ))}
    </button>
  );
  return (
    <div className="bulk" role="toolbar" aria-label={t("tasks.bulk")}>
      <span className="cnt">{t("tasks.bulk.selected", { count: ui.picked.length })}</span>
      <span className="sepv" />
      {b(t("tasks.date"), ["⇧", "D"], () => pick("when"))}
      {b(t("tasks.statusLabel"), ["S"], () => pick("status"))}
      {b(t("tasks.owner"), ["O"], () => pick("owner"))}
      {b(t("tasks.project"), ["⇧", "P"], () => pick("project"), {
        off: noTasks ? t("tasks.bulk.noProject") : undefined,
      })}
      {b(t("tasks.tags"), ["L"], () => pick("tags"), {
        off: noTasks ? t("tasks.bulk.noTags") : undefined,
      })}
      {b(t("tasks.priority"), ["P"], () => pick("prio"), {
        off: noTasks ? t("tasks.bulk.noPriority") : undefined,
      })}
      {b(t("tasks.bulk.done"), [], toggleDone)}
      {b(t("settings.delete"), ["⌘", "⌫"], delSel, { danger: true })}
      <span className="sepv" />
      <button
        className="bx"
        aria-label={t("tasks.bulk.clear")}
        title={`${t("tasks.bulk.clear")}  esc`}
        onClick={clearPicks}
      >
        {I.x}
      </button>
    </div>
  );
}

function Skeleton() {
  const t = useT();
  return (
    <div className="tl skel" aria-busy="true" aria-label={t("tasks.loading")}>
      {[0, 1].map((g) => (
        <div key={g}>
          <div className="gh">
            <i style={{ width: 90 }} />
          </div>
          {[70, 52, 64, 44].slice(0, g ? 2 : 4).map((w, i) => (
            <div key={i} className="row">
              <i style={{ width: `${w}%` }} />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

export function TasksView({ loading = false }: { loading?: boolean }): ReactElement {
  const ui = useUI(),
    m = useModel(),
    t = useT(),
    D = ui.display;
  const cols = [D.prio ? "16px" : "", D.id ? "48px" : "", "16px", "minmax(0,1fr)", "auto"]
    .filter(Boolean)
    .join(" ");
  const gs = groups(m, ui);
  const list = useRef<HTMLDivElement | null>(null);
  const [listEl, setListEl] = useState<HTMLDivElement | null>(null);
  const listRef = useCallback((n: HTMLDivElement | null) => {
    list.current = n;
    setListEl(n);
  }, []);
  const adding = useAddingSub(),
    keep = useKept();
  const rowH = ui.density === "compact" ? 33 : 40;
  const sizes = rowSizes.get(ui.density) ?? rowSizes.set(ui.density, new Map()).get(ui.density)!;
  const [measurement, remeasure] = useState(0);
  // Selection and scroll move the window over these lines without rebuilding all the offscreen rows.
  const layout = useMemo(() => {
    if (ui.layout !== "list") return [];
    return gs.map((g) => {
      if (g.section && ui.collapsed[g.section.key]) return { signature: g.key + "~" };
      const folded = groupFolded(ui.collapsed, g);
      const lines = linesOf(g, ui, adding);
      const index = new Map(lines.map((line, i) => [line.key, i]));
      return {
        signature: g.key + (folded ? "-" : "+") + lines.map((l) => l.key).join(","),
        g,
        folded,
        lines,
        index,
        offsets: offsetsOf(lines.map((l) => sizes.get(l.key) ?? rowH)),
      };
    });
  }, [gs, ui.layout, ui.collapsed, ui.folded, ui.showSubtasks, adding, sizes, rowH, measurement]);
  const order = useMemo(
    () => ui.density + "|" + layout.map((x) => x.signature).join("|"),
    [ui.density, layout],
  );
  useFlip(list, order);
  const view = useScrollWindow(listEl);
  const byKey = useRef(new Map<string, Group>());
  byKey.current = new Map(gs.map((g) => [g.key, g]));
  const groupOf = useCallback((k: string) => byKey.current.get(k), []);
  const picks = useMemo(() => new Set(ui.picked), [ui.picked]);
  const inProject = !!ui.project || !!overviewTab(m, ui) || sectioned(m, ui),
    today = todayKey();
  const pins = new Set([
    ui.sel?.kind === "task" ? ui.sel.id : "",
    ui.editing,
    ui.peek,
    ui.reveal,
    adding,
    adding && `+${adding}`,
    dragId,
    subDrag && subKey(subDrag.id, subDrag.sub),
  ]);
  const from = view.top - view.h,
    to = view.top + 2 * view.h;
  const blocks = new Map<string, ReactElement>();
  let y = 0;
  for (const { g, folded, lines, offsets, index } of layout) {
    if (!g) continue;
    const pinned: number[] = [];
    for (const key of pins) {
      const at = key ? index.get(key) : undefined;
      if (at !== undefined) pinned.push(at);
    }
    const top = y + (groupGaps.get(g.key) ?? GAP);
    y = top + (folded ? 0 : g.items.length ? offsets[offsets.length - 1] : rowH);
    // A folded group keeps its first screen of rows mounted, so folding and unfolding glide with the rows in place.
    const runs = windowRuns(
      offsets,
      folded ? Math.max(from - top, 0) : from - top,
      folded ? Math.min(to - top, view.h) : to - top,
      pinned,
    );
    const out: ReactElement[] = [];
    for (const r of runs) {
      if (r.gap)
        out.push(<div key={`gap${r.start}`} aria-hidden="true" style={{ height: r.gap }} />);
      for (const l of lines.slice(r.start, r.end)) {
        const t = keep(l.t);
        if (l.add) out.push(<SubAdd key={l.key} t={t} D={D} />);
        else if (l.sub !== undefined)
          out.push(
            <SubRow
              key={l.key}
              t={t}
              i={l.sub}
              last={!!l.last}
              picked={picks.has(l.key)}
              D={D}
              today={today}
            />,
          );
        else
          out.push(
            <Row
              key={l.key}
              t={t}
              gk={g.key}
              groupOf={groupOf}
              D={D}
              meta={rowMeta(m, t, D, inProject, today)}
              sel={ui.sel?.kind === "task" && ui.sel.id === t._id}
              picked={picks.has(t._id)}
              picking={ui.picked.length > 0}
              editing={ui.editing === t._id}
              open={!ui.folded[t._id]}
              foldable={ui.showSubtasks && !ui.picked.length}
            />,
          );
      }
    }
    const tail = tailGap(offsets, runs);
    if (tail) out.push(<div key="tail" aria-hidden="true" style={{ height: tail }} />);
    blocks.set(
      g.key,
      <GroupBlock key={g.key} g={g} folded={folded}>
        {out}
      </GroupBlock>,
    );
  }
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    let moved = false;
    for (const n of el.querySelectorAll<HTMLElement>(
      ".rows .row[data-task], .rows .row[data-subtask]",
    )) {
      const k = n.dataset.subtask ?? n.dataset.task!,
        h = n.offsetHeight;
      if (h && (sizes.get(k) ?? rowH) !== h) {
        sizes.set(k, h);
        moved = true;
      }
    }
    let end = el.getBoundingClientRect().top + el.clientTop - el.scrollTop;
    for (const n of el.querySelectorAll<HTMLElement>(".rows[data-g]")) {
      const r = n.getBoundingClientRect(),
        gap = Math.round(r.top - end);
      end = r.bottom;
      if (gap !== (groupGaps.get(n.dataset.g!) ?? GAP)) {
        groupGaps.set(n.dataset.g!, gap);
        moved = true;
      }
    }
    if (moved) remeasure((n) => n + 1);
  });
  const filtered = filterCount(ui.filters) > 0 || !!ui.tag;
  const [pjAdding, setPjAdding] = useState(false);
  const total = gs.reduce((n, g) => n + g.items.length, 0);
  const shown = useLoadState(!loading);
  useLayoutEffect(() => {
    const s = prunePicks({ picked: ui.picked, anchor: ui.pickAnchor }, (k) => {
      const { task, sub } = parseKey(k),
        t = m.task(task);
      return !!t && (sub === undefined || t.checklist.some((x) => x.id === sub));
    });
    if (s.picked !== ui.picked) setUI({ picked: s.picked, pickAnchor: s.anchor });
  });
  return (
    <section className="view">
      <div
        className="vh"
        onClick={(e) =>
          e.target === e.currentTarget || (e.target as Element).matches(".sp, .vh-div")
            ? deselect()
            : undefined
        }
      >
        {ui.project && m.project(ui.project) ? (
          <span className="vt crumbs">
            <button className="crumb" onClick={() => setUI({ project: null })}>
              {t("tasks.title")}
            </button>
            <span className="crumb-sep">{I.right}</span>
            <ProjectCrumb id={ui.project} />
          </span>
        ) : (
          <span className="vt">{t("tasks.title")}</span>
        )}
        <span className="vh-div" />
        <button
          className={`btn ghost fbtn ${filtered ? "on" : ""}`}
          title={`${t("tasks.filter")}  F`}
          onClick={openFilters}
        >
          <span>{I.filter}</span>
          {t("tasks.filter")}
          {filtered ? (
            <span className="badge">{filterCount(ui.filters) + (ui.tag ? 1 : 0)}</span>
          ) : null}
        </button>
        <span className="sp" />
        <div className="seg" role="radiogroup" aria-label={t("tasks.layout")}>
          {(["list", "board"] as const).map((l) => (
            <button
              key={l}
              role="radio"
              aria-checked={ui.layout === l}
              className={ui.layout === l ? "on" : ""}
              title={keyText(`${t(l === "list" ? "tasks.layout.list" : "tasks.layout.board")}  ⌘B`)}
              onClick={() => setUI({ layout: l })}
            >
              {t(l === "list" ? "tasks.layout.list" : "tasks.layout.board")}
            </button>
          ))}
        </div>
        <button
          className={`btn ghost dispbtn ${ui.layers.some((x) => x.type === "display") ? "on" : ""}`}
          title={t("tasks.display.options")}
          onClick={(e) => openDisplay(e.currentTarget.getBoundingClientRect())}
        >
          <span>{I.sliders}</span>
          {t("tasks.display")}
        </button>
        {ui.project || m.projects.length || pjAdding ? null : (
          <button
            className="btn ghost icon"
            aria-label={t("tasks.project.new")}
            title={t("tasks.project.new")}
            onClick={() => setPjAdding(true)}
          >
            {I.plus}
          </button>
        )}
      </div>
      {ui.project || !(m.projects.length || pjAdding) ? null : (
        <ProjectTabs adding={pjAdding} setAdding={setPjAdding} />
      )}
      <FilterBar />
      {shown === "loading" ? (
        <Skeleton />
      ) : shown === "offline" ? (
        <div className="tl">
          <Offline what="tasks" />
        </div>
      ) : !total && !(ui.showEmpty && gs.length) && allHidden(m, ui) ? (
        <div className="tl">
          <div className="empty-state">
            <span className="es-ic" aria-hidden="true">
              {I.eyeOff}
            </span>
            <b>{t("tasks.empty.allHidden")}</b>
            <span>{t("tasks.empty.allHiddenHint")}</span>
            <button className="btn" onClick={() => setUI({ hidden: [] })}>
              {t("tasks.empty.showAll")}
            </button>
          </div>
          <HiddenTray />
        </div>
      ) : ui.layout === "board" ? (
        <Board groups={gs} picks={picks} />
      ) : (
        <div
          ref={listRef}
          className={`tl ${ui.picked.length ? "picking" : ""}`}
          style={{ "--cols": cols } as CSSProperties}
          onClick={(e) => {
            if (!(e.target as Element).closest(".row, .gh, button, input, textarea")) deselect();
          }}
        >
          {total || ui.showEmpty ? (
            <GroupList gs={gs} block={(g) => blocks.get(g.key)!} />
          ) : hiddenStatuses(m, ui).length ? null : filtered ? (
            <div className="empty-state">
              <b>{t("tasks.empty.noMatch")}</b>
              <span>{t("tasks.empty.noMatchHint")}</span>
              <button className="btn" onClick={() => setUI({ filters: NO_FILTERS, tag: null })}>
                {t("tasks.empty.clearFilters")}
              </button>
            </div>
          ) : (
            <div className="empty-state">
              <b>
                {m.project(ui.project || overviewTab(m, ui))
                  ? t("tasks.empty.noneIn", {
                      project: m.project(ui.project || overviewTab(m, ui))!.name,
                    })
                  : t("tasks.empty.none")}
              </b>
              <span>{t("tasks.empty.hint")}</span>
              <button className="btn pri" onClick={() => openQuick()}>
                {t("tasks.newTask")} <kbd>N</kbd>
              </button>
            </div>
          )}
          <HiddenTray />
        </div>
      )}
      <BulkBar />
    </section>
  );
}

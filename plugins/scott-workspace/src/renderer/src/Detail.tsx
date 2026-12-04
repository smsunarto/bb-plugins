// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/Detail.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// The task page: title, description and subtasks on the left, properties on the right.
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from "react";
import { dkey, dur, longDate, todayKey } from "../../shared/time";
import { DUR, EASE, easeCss } from "../../shared/motion";
import { dateTone } from "../../shared/rowMeta";
import { idOf, PRIO_KEY, STATUS_KEY, type ChecklistItem, type Task } from "../../shared/types";
import { t as tr, type Key } from "../../shared/i18n";
import { useT } from "../../shared/i18n/react";
import {
  loadOwners,
  openMenu,
  pick,
  pickSubtaskOwner,
  pickSubtaskStatus,
  subtaskOwnerMenu,
  subtaskOf,
  subtaskStatusMenu,
  writeSubtask,
  type PickKind,
} from "./actions";
import { newSubtaskId, type SubtaskEdit } from "../../shared/ops";
import { subKey } from "../../shared/selection";
import { act, isLocked, useLocked, useModel } from "./data";
import { openExternal } from "./integrationsData";
import { Dot, I, OwnerFace, PrioIcon, ProgressRing, ProjectIcon, StatusIcon } from "./icons";
import { setUI, toast, useUI, type MenuSpec } from "./store";
import { goBack, openTask } from "./Tabs";
import { subtaskProgress, subtaskStatus, toggledSubtask } from "../../shared/tasksModel";
import { Offline, useLoadState } from "./Connection";
import { DatePicker } from "./DatePicker";
import { taskNotesModule } from "./editorModules";
import { SaveState } from "./SaveState";
import {
  edit,
  flush as flushDraft,
  reopen,
  shownOf,
  useDraft,
  dropLocal,
  keepLocal,
  bindLocal,
  moveLocal,
  sendLocal,
  useLocalsOf,
  useRowText,
  type Shown,
} from "./saver";
import type { Editor } from "@tiptap/react";
import "./subtasks.css";
import "./TaskPage.css";

const autosize = (el: HTMLTextAreaElement | null) => {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = el.scrollHeight + "px";
};

/**
 * A text field that edits live but doesn't fight the user while focused. `sync` runs whenever it takes the value (and
 * whenever `version` moves), so the caller can capture what the field now shows.
 */
function useLiveText(
  id: string,
  value: string,
  version: string | undefined,
  sync: () => void,
): [string, (v: string) => void, React.RefObject<HTMLTextAreaElement | null>] {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(value);
  const synced = useRef(sync);
  synced.current = sync;
  useEffect(() => {
    if (document.activeElement === ref.current) return;
    setText(value);
    synced.current();
  }, [id, value, version]);
  return [text, setText, ref];
}

/** The slots subtask renames keep their text in (saver.ts keepLocal): `subtask-edit`, then a key of the rename's own. */
const RENAME = "subtask-edit";
/**
 * A new rename's slot: the subtask's id and a nonce made when its editor opens, never made again, so a later rename
 * can't land on a kept one's stored copy.
 */
const newRenameSlot = (sub: string): string => {
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  return `${RENAME}-${sub}-${nonce}`;
};
/** A rename open on, or kept for, a subtask: its id, and the text it read when the rename opened. */
interface Rename {
  slot: string;
  sub: string;
  opened: string;
}

/** Adds a subtask, or duplicates or moves one, by its id: it lands on that one wherever it is now, or nowhere. */
const writeSubtasks = (t: Task, edit: SubtaskEdit, msg?: string) =>
  act({ kind: "updateTask", id: t._id, patch: { subtasks: [edit] } }, msg);

/**
 * Right-click on a subtask, on the task page or nested under its task in the list. Every action names subtask `it` by
 * its id, taken when the menu opens, so it acts on that subtask wherever another window moves it.
 */
export function subtaskMenu(t: Task, it: ChecklistItem, rename: () => void): MenuSpec {
  const now = () => subtaskOf(t._id, it.id) ?? it;
  return {
    placeholder: tr("tasks.subtask.actions"),
    rows: [t._id],
    items: (q) =>
      [
        { label: tr("tasks.subtask.rename"), icon: I.pencil, run: rename },
        {
          label: tr("tasks.statusLabel"),
          icon: <StatusIcon s={subtaskStatus(it)} />,
          keys: ["S"],
          run: () => pickSubtaskStatus(t._id, it.id),
          submenu: () => subtaskStatusMenu(t._id, it.id),
        },
        {
          label: it.owner
            ? tr("tasks.subtask.ownerName", { name: it.owner.name })
            : tr("tasks.owner"),
          icon: it.owner ? <OwnerFace o={it.owner} /> : I.user,
          keys: ["O"],
          run: () => pickSubtaskOwner(t._id, it.id),
          submenu: () => subtaskOwnerMenu(t._id, it.id),
        },
        {
          label: it.done ? tr("tasks.subtask.reopenIt") : tr("tasks.subtask.completeIt"),
          icon: I.check,
          run: () => void writeSubtask(t._id, now(), toggledSubtask(now())),
        },
        {
          label: tr("tasks.subtask.duplicate"),
          icon: I.plus,
          run: () =>
            void writeSubtasks(
              t,
              { id: it.id ?? "", copy: newSubtaskId() },
              tr("tasks.subtask.duplicated"),
            ),
        },
        {
          label: tr("tasks.subtask.delete"),
          icon: I.x,
          run: () => void writeSubtask(t._id, it, null, tr("tasks.subtask.deleted")),
        },
      ].filter((x) => x.label.toLowerCase().includes(q.toLowerCase())),
  };
}

let pending: { id: string; sub: string; edit: boolean } | null = null;

/** Opens a task's page with one of its subtasks (by id) in view, optionally renaming it. */
export function openSubtask(id: string, sub: string | undefined, edit = false): void {
  if (!sub) return openTask(id);
  pending = { id, sub, edit };
  openTask(id);
}

const FROM: Record<string, Key> = {
  tasks: "tasks.title",
  cal: "tasks.place.calendar",
  inbox: "tasks.place.inbox",
  documents: "tasks.place.documents",
  document: "tasks.place.document",
};

function Crumbs({ t: task }: { t?: Task }) {
  const t = useT();
  // yoji's crumb named the tab the task was opened from; Workspace opens tasks from the list or a project's list.
  const m = useModel(),
    ui = useUI();
  const project = m.project(ui.project),
    from = { kind: "tasks" as const };
  return (
    <div className="vh tp-head">
      <span className="vt crumbs">
        <button className="crumb" onClick={goBack}>
          {project ? <ProjectIcon c={project.color} icon={project.icon} /> : null}
          {project?.name ?? t(FROM[from?.kind ?? "tasks"] ?? "tasks.title")}
        </button>
        <span className="crumb-sep">{I.right}</span>
        {task ? <span className="crumb-cur tp-id">{idOf(task)}</span> : null}
      </span>
    </div>
  );
}

/** The title field. Typing redraws only the field; the page redraws when the saved title reaches the snapshot. */
function TaskTitle({ task, notes }: { task: Task; notes: RefObject<Editor | null> }) {
  const t = useT();
  const id = task._id;
  const locked = useLocked(id);
  // The saver keeps what was typed until the server confirms it, so a failed save leaves the text and says so.
  // A blank inline rename left as a draft isn't the title; the list's rename reopens on it.
  const typed = useDraft(id, "title", (d) => (d?.invalid ? undefined : d?.notes));
  // What the field shows, with its version or the draft it holds: what the next keystroke is typed over.
  const base = useRef<Shown>(shownOf(id, "title"));
  const [title, setTitle, titleRef] = useLiveText(
    id,
    typed ?? task.title,
    task._v?.title,
    () => (base.current = shownOf(id, "title")),
  );
  useEffect(() => {
    reopen(id, "title");
    return () => flushDraft(id, "title");
  }, [id]);
  useLayoutEffect(() => {
    autosize(titleRef.current);
  }, [title]);
  return (
    <>
      <textarea
        ref={titleRef}
        className="tp-title"
        aria-label={t("tasks.taskTitle")}
        // An Undo or Redo of this task is out: nothing is typed over what it's about to write.
        readOnly={locked}
        rows={1}
        spellCheck={false}
        value={title}
        onChange={(e) => {
          const v = e.target.value.replace(/\n/g, " ");
          // Typed over what the field showed, even if another window saved since: the server decides by its version.
          base.current = edit(id, "title", v, base.current) ?? base.current;
          setTitle(v);
        }}
        // Workspace: one line at rest, all of it while editing (TaskPage.css), so its height follows focus.
        onFocus={(e) => autosize(e.currentTarget)}
        onBlur={(e) => {
          autosize(e.currentTarget);
          flushDraft(id, "title");
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          if (notes.current) notes.current.commands.focus("start");
          else e.currentTarget.blur();
        }}
      />
      <SaveState
        id={id}
        field="title"
        onTheirs={() => {
          setTitle(task.title);
          base.current = shownOf(id, "title");
        }}
      />
    </>
  );
}

export function TaskBody({ t: task }: { t: Task }) {
  const t = useT();
  const m = useModel();
  const b = m.sessionOf(task);
  // The subtask editors' text lives in the saver's local store (keepLocal), stored as it's typed, so the row can go
  // under them without losing it; and like every editor of the row they take no typing while it's busy.
  const id = task._id;
  const adding = useRowText(id, "subtask");
  const busy = adding.busy;
  const item = adding.kept?.text ?? "";
  const setItem = (text: string) => adding.keep({ text });
  // Each subtask's rename keeps its text in a slot of its own, made when its editor opens (newRenameSlot), so one
  // rename never drops or overwrites another's. A rename shows on the subtask it was typed over wherever that is now
  // (whichSubtask), and its write lands there or nowhere: a peer's reorder, insert or delete never sends it to another.
  // A kept one (a reload, a Restore, a failed write) opens again there, without taking the keyboard: only the person
  // opening an editor focuses it.
  const kept = useLocalsOf(id, RENAME);
  const [editing, setEditing] = useState<Rename | null>(null);
  // Each rename shows on its subtask, found by id wherever it is now. A kept rename from before ids names only the text
  // it opened on: it binds, once, to the one subtask with that text; with none or several it can't tell which.
  const shown = new Map<string, Rename>(),
    unplaced: string[] = [],
    binds: [string, string][] = [];
  const place = (r: Rename) => {
    if (task.checklist.some((x) => x.id === r.sub) && !shown.has(r.sub)) shown.set(r.sub, r);
    else unplaced.push(r.slot);
  };
  if (editing) place(editing);
  for (const [slot, v] of kept) {
    if (slot === editing?.slot) continue;
    if (v.sub) {
      place({ slot, sub: v.sub, opened: v.opened ?? "" });
      continue;
    }
    const same = task.checklist.filter((x) => x.text === v.opened);
    if (same.length === 1 && same[0]!.id && !shown.has(same[0]!.id)) {
      binds.push([slot, same[0]!.id]);
      shown.set(same[0]!.id, { slot, sub: same[0]!.id, opened: v.opened ?? "" });
    } else unplaced.push(slot);
  }
  const keptAt = new Map(kept);
  // A kept rename whose subtask went (or that can't tell which it was) moves to the add field, where it can be added
  // or cleared, rather than stay kept where nothing shows it. One from before ids that found its subtask remembers it.
  useEffect(() => {
    for (const [slot, sub] of binds) bindLocal(id, slot, sub);
    for (const slot of unplaced) {
      moveLocal(id, slot, "subtask");
      if (slot === editing?.slot) setEditing(null);
    }
  });
  const startRename = (sub: string | undefined) => {
    const it = task.checklist.find((x) => x.id === sub);
    if (it?.id)
      setEditing(shown.get(it.id) ?? { slot: newRenameSlot(it.id), sub: it.id, opened: it.text });
  };
  // The rename's Enter: the person chose to save, even text this page didn't type (`held`), which a blur leaves alone.
  const chose = useRef(false);
  // The subtask being dragged, by id (wherever another window moves it), and the slot it would drop into.
  const [drag, setDrag] = useState<{ sub: string; to: number } | null>(null);
  const dragFrom = drag ? task.checklist.findIndex((x) => x.id === drag.sub) : -1;
  const dropsAt = drag && dragFrom >= 0 && drag.to !== dragFrom && drag.to !== dragFrom + 1;
  useEffect(() => void loadOwners().catch(() => undefined), []);
  const list = useRef<HTMLDivElement>(null),
    addInput = useRef<HTMLTextAreaElement>(null),
    notes = useRef<Editor | null>(null);
  const Notes = taskNotesModule.use()?.Notes;
  useEffect(() => {
    if (pending?.id !== task._id) return;
    const { sub, edit } = pending;
    pending = null;
    const el = list.current?.querySelector<HTMLElement>(`[data-sub-id="${sub}"]`);
    el?.scrollIntoView({ block: "center" });
    el?.animate([{ background: "var(--shine)" }, { background: "transparent" }], {
      duration: DUR.highlight,
      easing: easeCss(EASE.enter),
    });
    if (edit) startRename(sub);
  }, [task._id]);
  const pk = (kind: PickKind) => () => {
    if (isLocked(task._id)) return void toast(tr("tasks.lockedRow"), false, "error");
    setUI({ sel: { kind: "task", id: task._id } });
    pick(kind);
  };
  const setSubtaskDate = (it: ChecklistItem, date: string) => {
    const { date: _, ...rest } = it;
    void writeSubtask(id, it, date ? { ...rest, date } : rest);
  };
  const addSubtask = () => {
    // While the row is busy the text stays in the field (and the store) for when it's done.
    if (!item.trim() || isLocked(id)) return false;
    // The text stays stored until the write is confirmed; a failed one puts it back (saver.ts sendLocal).
    adding.send(
      writeSubtasks(task, { add: { id: newSubtaskId(), text: item.trim(), done: false } }),
    );
    return true;
  };
  const progress = subtaskProgress(task.checklist),
    cr = new Date(task.createdAt),
    project = m.project(task.project);
  const when = b ? (
    <>
      <span>{longDate(b.day)}</span>
      {b.title ? (
        <span className="sub tp-session">
          <Dot c={m.sessionColor(b)} />
          {b.title}
        </span>
      ) : null}
    </>
  ) : task.day || task.due ? (
    <span>{longDate((task.day || task.due)!)}</span>
  ) : null;
  const day = b?.day ?? task.day ?? task.due,
    tone =
      day && task.status !== "done"
        ? dateTone(day, todayKey(), b || task.day ? m.overdue(task) : undefined)
        : "";
  return (
    <div className="tp-scroll">
      <div className="tp-wrap">
        <div className="tp-main">
          <TaskTitle task={task} notes={notes} />
          {Notes ? (
            <Notes
              key={task._id}
              id={task._id}
              notes={task.notes}
              version={task._v?.notes}
              editorRef={notes}
            />
          ) : (
            <div className="docs-prose tp-notes" aria-label={t("tasks.detail.description")}>
              <p className="is-editor-empty" data-placeholder={t("tasks.detail.descriptionHint")} />
            </div>
          )}
          <div
            className="tp-subs subtasks"
            role="group"
            aria-label={t("tasks.subtasks")}
            ref={list}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.stopPropagation();
            }}
          >
            <div className="tp-subhead">
              <span className="tp-sublab">{t("tasks.subtasks")}</span>
              {progress.total ? (
                <span className={`tp-progress ${progress.ratio >= 1 ? "all" : ""}`}>
                  <ProgressRing ratio={progress.ratio} />
                  {progress.done}/{progress.total}
                </span>
              ) : null}
              <span className="sp" />
              <button
                type="button"
                className="tp-ib"
                aria-label={t("tasks.subtask.new")}
                onClick={() => addInput.current?.focus()}
              >
                {I.plus}
              </button>
            </div>
            {task.checklist.map((it, i) => (
              <div
                key={it.id ?? `#${i}`}
                data-sub-id={it.id}
                data-task-id={task._id}
                data-subtask={subKey(task._id, it.id, i)}
                className={`chk tp-sub ${it.done ? "on" : ""} ${dropsAt ? (drag.to === i ? "drop-above" : drag.to === i + 1 && i === task.checklist.length - 1 ? "drop-below" : "") : ""}`}
                draggable={!!it.id && !shown.has(it.id)}
                onDragStart={(e) => {
                  if (!it.id) return;
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("application/x-yoji-subtask", it.id);
                  setDrag({ sub: it.id, to: i });
                }}
                onDragOver={(e) => {
                  if (!drag) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const r = e.currentTarget.getBoundingClientRect(),
                    to = e.clientY < r.top + r.height / 2 ? i : i + 1;
                  if (to !== drag.to) setDrag({ ...drag, to });
                }}
                onDrop={(e) => {
                  if (!drag) return;
                  e.preventDefault();
                  e.stopPropagation();
                  setDrag(null);
                  if (!dropsAt) return;
                  // Before the subtask shown below the drop line now (none: the end); the dragged one goes by its id.
                  void writeSubtasks(task, {
                    id: drag.sub,
                    move: true,
                    before: task.checklist[drag.to]?.id ?? null,
                  });
                }}
                onDragEnd={() => setDrag(null)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  openMenu(subtaskMenu(task, it, () => startRename(it.id)));
                }}
              >
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={it.done}
                  aria-label={t("tasks.subtask.nth", { n: i + 1, title: it.text })}
                  className="tp-check"
                  onClick={() => void writeSubtask(id, it, toggledSubtask(it))}
                >
                  <StatusIcon s={subtaskStatus(it)} />
                </button>
                {(() => {
                  const r = it.id ? shown.get(it.id) : undefined;
                  if (!r) return null;
                  const renaming = keptAt.get(r.slot);
                  const close = () => setEditing((e) => (e?.slot === r.slot ? null : e));
                  return (
                    <textarea
                      key={r.slot}
                      rows={1}
                      className="subtask-field"
                      autoFocus={editing?.slot === r.slot}
                      readOnly={busy}
                      aria-label={t("tasks.subtask.title")}
                      defaultValue={renaming ? renaming.text : r.opened}
                      onChange={(e) => {
                        const text = e.currentTarget.value;
                        if (text)
                          return keepLocal(id, r.slot, {
                            text,
                            opened: r.opened,
                            sub: r.sub,
                          });
                        dropLocal(id, r.slot);
                        void writeSubtask(id, it, null);
                        close();
                        requestAnimationFrame(() => addInput.current?.focus());
                      }}
                      onBlur={(e) => {
                        const value = e.currentTarget.value;
                        // Text this page didn't type here (another tab's, or put back after a failed write) waits for
                        // Enter: leaving the field submits nothing, and the field stays open with it.
                        if (renaming?.held && !chose.current && value === renaming.text) return;
                        chose.current = false;
                        const text = value.trim();
                        // While the row is busy the rename stays in the store, and opens again when it's done.
                        if (isLocked(id)) return close();
                        // Only text typed here: an editor left as it opened sends nothing, even when another
                        // window renamed the subtask since (its new text stays).
                        if (text && text !== r.opened && text !== it.text)
                          sendLocal(id, r.slot, writeSubtask(id, it, { ...it, text }));
                        else dropLocal(id, r.slot);
                        close();
                      }}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === "Enter") {
                          e.preventDefault();
                          chose.current = true;
                          e.currentTarget.blur();
                        }
                        if (e.key === "Escape") {
                          e.currentTarget.value = it.text;
                          dropLocal(id, r.slot);
                          e.currentTarget.blur();
                        }
                      }}
                    />
                  );
                })() ?? (
                  <span className="subtask-text" title={it.text} onClick={() => startRename(it.id)}>
                    {it.text}
                  </span>
                )}
                {it.owner ? (
                  <button
                    type="button"
                    className="tp-owner"
                    title={`${t("tasks.ownerName", { name: it.owner.name })}  O`}
                    aria-label={t("tasks.ownerName", { name: it.owner.name })}
                    onClick={() => pickSubtaskOwner(task._id, it.id)}
                  >
                    <OwnerFace o={it.owner} size={18} />
                  </button>
                ) : null}
                <DatePicker
                  className="subtask-date"
                  label={t("tasks.subtask.dateFor", { n: i + 1, title: it.text })}
                  placeholder=""
                  value={it.date ?? ""}
                  tone={it.date && !it.done ? dateTone(it.date, todayKey()) : ""}
                  onChange={(k) => setSubtaskDate(it, k)}
                />
                <button
                  type="button"
                  className="tp-ib tp-more"
                  aria-label={t("tasks.subtask.actionsFor", { n: i + 1 })}
                  onClick={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    openMenu({
                      ...subtaskMenu(task, it, () => startRename(it.id)),
                      anchor: { left: r.right - 240, top: r.bottom + 4 },
                      width: 240,
                    });
                  }}
                >
                  {I.dots}
                </button>
              </div>
            ))}
            <div className="chk subtask-add">
              <button
                type="button"
                className="subtask-plus"
                aria-label={t("tasks.subtask.add")}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  addSubtask();
                  addInput.current?.focus();
                }}
              >
                {I.plus}
              </button>
              <textarea
                ref={addInput}
                rows={1}
                className="subtask-field"
                aria-label={t("tasks.subtask.title")}
                placeholder={t("tasks.subtask.addHint")}
                readOnly={busy}
                value={item}
                onChange={(e) => setItem(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== "Enter") return;
                  e.preventDefault();
                  addSubtask();
                }}
              />
            </div>
          </div>
        </div>
        <aside
          className="tp-side"
          aria-label={t("tasks.detail.properties")}
          aria-busy={busy || undefined}
        >
          <div className="tp-lab">{t("tasks.detail.properties")}</div>
          <button type="button" className="tp-prop" onClick={pk("status")}>
            <StatusIcon s={task.status} />
            {t(STATUS_KEY[task.status])}
          </button>
          <button
            type="button"
            className={`tp-prop ${task.priority ? "" : "dim"}`}
            onClick={pk("prio")}
          >
            <PrioIcon p={task.priority} />
            {task.priority ? t(PRIO_KEY[task.priority]) : t("tasks.detail.setPriority")}
          </button>
          <button type="button" className="tp-prop" onClick={pk("len")}>
            {I.len}
            {dur(task.length)}
            {b && !m.solo(b) ? (
              <span className="sub">
                {t("tasks.detail.ofSession", { length: dur(b.end - b.start) })}
              </span>
            ) : null}
          </button>
          <button
            type="button"
            className={`tp-prop ${when ? "" : "dim"} ${tone}`}
            onClick={pk("when")}
          >
            {tone === "late" ? I.calX : I.cal}
            {when ? <span className="tp-val">{when}</span> : t("tasks.schedule")}
          </button>
          {task.link ? (
            <div className="tp-link">
              <button
                type="button"
                className="tp-prop"
                title={task.link}
                onClick={() => openExternal(task.link!)}
              >
                {I.link}
                <span className="trunc">{task.link.replace(/^https?:\/\//, "")}</span>
              </button>
              <button
                type="button"
                className="tp-ib"
                aria-label={t("tasks.link.edit")}
                title={t("tasks.link.edit")}
                onClick={pk("link")}
              >
                {I.pencil}
              </button>
            </div>
          ) : (
            <button type="button" className="tp-prop dim" onClick={pk("link")}>
              {I.link}
              {t("tasks.link.add")}
            </button>
          )}
          <button
            type="button"
            className={`tp-prop ${task.owner ? "" : "dim"}`}
            onClick={pk("owner")}
            title={`${t("tasks.owner")}  O`}
          >
            {task.owner ? <OwnerFace o={task.owner} /> : I.user}
            {task.owner?.name ?? t("tasks.detail.setOwner")}
          </button>
          <div className="tp-lab">{t("tasks.detail.labels")}</div>
          <button
            type="button"
            className={`tp-prop ${task.tags.length ? "wrap" : "dim"}`}
            onClick={pk("tags")}
          >
            {task.tags.length ? (
              task.tags.map((k) => (
                <span key={k} className="tp-pill">
                  <Dot c={m.tagColor(k)} />
                  {k}
                </span>
              ))
            ) : (
              <>
                {I.hash}
                {t("tasks.detail.addLabel")}
              </>
            )}
          </button>
          <div className="tp-lab">{t("tasks.project")}</div>
          <button
            type="button"
            className={`tp-prop ${project ? "" : "dim"}`}
            onClick={pk("project")}
          >
            <ProjectIcon c={project?.color} icon={project?.icon} />
            {project?.name ?? t("tasks.detail.addToProject")}
          </button>
          <div className="tp-lab">{t("tasks.detail.created")}</div>
          <div className="tp-prop static">{longDate(dkey(cr))}</div>
        </aside>
      </div>
    </div>
  );
}

/** The task page's frame while the first snapshot loads, so a deep link opens on its final layout. */
function TaskSkeleton() {
  const t = useT();
  return (
    <div className="tp-scroll skel" aria-busy="true" aria-label={t("tasks.loading")}>
      <div className="tp-wrap">
        <div className="tp-main">
          <i style={{ width: "46%", height: 18, margin: "10px 0 24px" }} />
          {[82, 64, 72].map((w) => (
            <i key={w} style={{ width: `${w}%`, margin: "0 0 12px" }} />
          ))}
        </div>
        <aside className="tp-side">
          <i style={{ width: 64, margin: "6px 0 16px" }} />
          {[72, 56, 48, 80].map((w) => (
            <i key={w} style={{ width: w, margin: "0 0 22px" }} />
          ))}
        </aside>
      </div>
    </div>
  );
}

/** The task page. `loading` holds its frame until the first snapshot arrives. */
export function Detail({ loading = false }: { loading?: boolean }): ReactElement {
  const ui = useUI(),
    m = useModel(),
    t = useT();
  const task = m.task(ui.detail);
  const shown = useLoadState(!loading);
  return (
    <section className="view tp">
      <Crumbs t={task} />
      {shown === "loading" ? (
        <TaskSkeleton />
      ) : shown === "offline" ? (
        <Offline what="tasks" />
      ) : task ? (
        <TaskBody key={task._id} t={task} />
      ) : (
        <div className="empty-state">
          <b>{t("tasks.detail.gone")}</b>
          <button className="btn" onClick={goBack}>
            {t("tasks.back")}
          </button>
        </div>
      )}
    </section>
  );
}

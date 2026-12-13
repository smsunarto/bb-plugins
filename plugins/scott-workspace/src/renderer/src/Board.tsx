// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/Board.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// The Tasks board: one column per group, cards you can drag between columns. The board keeps one drop
// target: the column under the cursor and the first card whose middle is below it (or the column's end),
// so gaps between cards never jump to the bottom; it clears when any drag ends, wherever it was dropped.
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type ReactElement,
} from "react";
import { rowMeta, type RowMeta } from "../../shared/rowMeta";
import { todayKey } from "../../shared/time";
import { idOf, type Task } from "../../shared/types";
import { clickTask, moveToGroup, openQuick, reorder } from "./actions";
import { useFlip } from "./motion";
import { getModel, useModel } from "./data";
import { Dot, I, OwnerFace, PrioIcon, StatusIcon } from "./icons";
import { getUI, setUI, useUI, type Display } from "./store";
import type { Group } from "../../shared/tasksModel";
import { useT } from "../../shared/i18n/react";
import {
  GroupIconView,
  HiddenTray,
  HideButton,
  RowTitle,
  SubCount,
  TitleEdit,
  TitleRetry,
} from "./TasksView";

type Drop = { col: string; before: string | null } | null;
type SetDrop = (d: Drop) => void;

let dragId: string | null = null;

/** Whether the card being dragged may land in `g`: groups that set a property, or its own column. */
const accepts = (g: Group) => !!dragId && (!!g.target || g.items.some((x) => x._id === dragId));

const sameDrop = (a: Drop, b: Drop) => a?.col === b?.col && a?.before === b?.before;

interface CardProps {
  task: Task;
  D: Display;
  meta: RowMeta;
  sel: boolean;
  picked: boolean;
  editing: boolean;
  edge: "above" | "below" | null;
}

// Realtime deltas replace the model even when all the metadata on a card is unchanged.
const sameCard = (a: CardProps, b: CardProps): boolean =>
  a.task === b.task &&
  a.D === b.D &&
  a.sel === b.sel &&
  a.picked === b.picked &&
  a.editing === b.editing &&
  a.edge === b.edge &&
  (a.meta === b.meta || JSON.stringify(a.meta) === JSON.stringify(b.meta));

const Card = memo(function Card({ task, D, meta, sel, picked, editing, edge }: CardProps) {
  const t = useT();
  return (
    <div
      className={`card ${sel ? "sel" : ""} ${picked ? "picked" : ""} ${edge ? `drop-${edge}` : ""} ${task.status === "done" || task.status === "canceled" ? "done" : ""}`}
      data-task={task._id}
      draggable={!editing}
      onDragStart={(e) => {
        dragId = task._id;
        e.dataTransfer.setData("text/yoji-task", task._id);
        e.dataTransfer.effectAllowed = "move";
      }}
      onClick={(e) => clickTask(e, task._id)}
    >
      <div className="card-top">{D.id ? <span className="id dim">{idOf(task)}</span> : null}</div>
      <div className="card-title">
        <StatusIcon s={task.status} />
        {editing ? (
          <TitleEdit t={task} />
        ) : (
          <span
            title={`${task.title}\n${t("tasks.renameTask")}`}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey) return;
              e.stopPropagation();
              setUI({ sel: { kind: "task", id: task._id }, picked: [], editing: task._id });
            }}
          >
            <RowTitle t={task} />
          </span>
        )}
        {editing ? null : <TitleRetry t={task} />}
      </div>
      <div className="card-meta">
        {D.prio && task.priority ? (
          <span className="cm prio">
            <PrioIcon p={task.priority} />
          </span>
        ) : null}
        <SubCount t={task} />
        {meta.length ? (
          <span className="cm">
            {I.len}
            {meta.length}
          </span>
        ) : null}
        {meta.due ? (
          <span className={`cm ${meta.due.tone}`}>
            {meta.due.tone === "late" ? I.calX : I.cal}
            {meta.due.label}
          </span>
        ) : null}
        {meta.when ? (
          <span className={`cm ${meta.when.tone}`}>
            {meta.when.tone === "late" ? I.calX : I.cal}
            {meta.when.label}
          </span>
        ) : null}
        {meta.tag ? (
          <span className="cm">
            <Dot c={meta.tag.color} />
            {meta.tag.name}
            {meta.tag.more ? ` +${meta.tag.more}` : ""}
          </span>
        ) : null}
        {task.owner ? (
          <span className="cm" title={t("tasks.ownerName", { name: task.owner.name })}>
            <OwnerFace o={task.owner} />
          </span>
        ) : null}
      </div>
    </div>
  );
}, sameCard);

function Column({
  g,
  drop,
  setDrop,
  picks,
}: {
  g: Group;
  drop: Drop;
  setDrop: SetDrop;
  picks: ReadonlySet<string>;
}) {
  const t = useT();
  const ui = useUI(),
    m = useModel(),
    D = ui.display;
  const today = todayKey();
  const metadata = useMemo(
    () => g.items.map((task) => rowMeta(m, task, D, true, today)),
    [m, g, D, today, t],
  );
  const over = drop?.col === g.key;
  const selected = !picks.size && ui.sel?.kind === "task" ? ui.sel.id : null;
  return (
    <div
      className={`bcol ${over ? "drop" : ""}`}
      onDragOver={(e: DragEvent) => {
        if (!accepts(g)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        const cards = [...e.currentTarget.querySelectorAll<HTMLElement>(".card[data-task]")];
        const hit = cards.find(
          (el) =>
            el.dataset.task !== dragId &&
            e.clientY < el.getBoundingClientRect().top + el.offsetHeight / 2,
        );
        const want: Drop = { col: g.key, before: hit?.dataset.task ?? null };
        if (!sameDrop(drop, want)) setDrop(want);
      }}
      onDragLeave={(e) => {
        if (over && !e.currentTarget.contains(e.relatedTarget as Node | null)) setDrop(null);
      }}
      onDrop={(e) => {
        e.preventDefault();
        const id = dragId ?? e.dataTransfer.getData("text/yoji-task");
        setDrop(null);
        dragId = null;
        const t = getModel().task(id);
        const at = g.items.findIndex((x) => x._id === id);
        if (
          !t ||
          !over ||
          drop.before === id ||
          (at >= 0 && (g.items[at + 1]?._id ?? null) === drop.before)
        )
          return;
        if (!g.items.some((x) => x._id === id) && g.target && getUI().order !== "manual")
          return moveToGroup([t], g.target, g.name);
        reorder(id, drop.before, g);
      }}
    >
      <div className="bcol-h">
        <GroupIconView icon={g.icon} />
        <span className="nm" title={g.name}>
          {g.name}
        </span>
        <span className="n">{g.items.length}</span>
        <span className="sp" />
        <HideButton g={g} />
        {g.status ? (
          <button
            className="add"
            aria-label={t("tasks.newTaskIn", { name: g.name })}
            title={t("tasks.newTask")}
            onClick={() => openQuick(g.status)}
          >
            {I.plus}
          </button>
        ) : null}
      </div>
      <div className="bcol-cards">
        {g.items.map((task, i) => {
          const id = task._id;
          const here = over && dragId !== id;
          return (
            <Card
              key={id}
              task={task}
              D={D}
              meta={metadata[i]}
              sel={selected === id}
              picked={picks.has(id)}
              editing={ui.editing === id}
              edge={
                here && drop.before === id
                  ? "above"
                  : here && drop.before === null && i === g.items.length - 1
                    ? "below"
                    : null
              }
            />
          );
        })}
        {!g.items.length ? (
          <div className="bcol-empty">{g.target ? t("tasks.dropHere") : t("tasks.noTasks")}</div>
        ) : null}
      </div>
    </div>
  );
}

export function Board({
  groups,
  picks,
}: {
  groups: Group[];
  picks: ReadonlySet<string>;
}): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  const [drop, setDrop] = useState<Drop>(null);
  // Workspace: cards glide only when the columns' contents or order change (motion.ts).
  const order = useMemo(
    () => groups.map((g) => `${g.key}:${g.items.map((t) => t._id).join(",")}`).join("|"),
    [groups],
  );
  useFlip(root, order);
  useEffect(() => {
    const end = () => {
      dragId = null;
      setDrop(null);
    };
    window.addEventListener("dragend", end, true);
    window.addEventListener("drop", end);
    return () => {
      window.removeEventListener("dragend", end, true);
      window.removeEventListener("drop", end);
    };
  }, []);
  return (
    <div
      ref={root}
      className="board"
      style={{ "--cols": groups.length } as CSSProperties}
      onClick={(e) => {
        if (!(e.target as Element).closest('.card,button,[role="button"],input'))
          setUI({ sel: null, picked: [] });
      }}
    >
      {groups.map((g) => (
        <Column key={g.key} g={g} drop={drop} setDrop={setDrop} picks={picks} />
      ))}
      <HiddenTray board />
    </div>
  );
}

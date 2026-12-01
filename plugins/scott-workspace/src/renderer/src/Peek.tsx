// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/Peek.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// Hold Space over a task to peek at it without opening its page.
import { useLayoutEffect, useState, type ReactElement } from "react";
import { dur, longDate } from "../../shared/time";
import { idOf, PRIO_KEY, STATUS_KEY } from "../../shared/types";
import { useT } from "../../shared/i18n/react";
import { useModel } from "./data";
import { Dot, I, PrioIcon, StatusIcon } from "./icons";
import { useUI } from "./store";
import { notesText } from "../../shared/documentContent";

export function Peek(): ReactElement | null {
  const ui = useUI(),
    m = useModel(),
    t = useT(),
    task = m.task(ui.peek);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    if (!task) return setPos(null);
    const r = document.querySelector(`[data-task="${task._id}"]`)?.getBoundingClientRect();
    const w = 380,
      h = 320;
    if (!r) return setPos({ left: (window.innerWidth - w) / 2, top: 120 });
    const below = r.bottom + h + 12 < window.innerHeight;
    setPos({
      left: Math.max(12, Math.min(r.left + 40, window.innerWidth - w - 12)),
      top: below ? r.bottom + 6 : Math.max(12, r.top - h - 6),
    });
  }, [task]);
  if (!task || !pos) return null;
  const done = task.checklist.filter((x) => x.done).length,
    when = m.whenLabel(task);
  return (
    <div
      className="pop peek"
      style={pos}
      role="dialog"
      aria-label={t("tasks.peek.label", { title: task.title })}
    >
      <div className="peek-id">
        <span className="id">{idOf(task)}</span>
        <span className="sp" />
        <kbd>space</kbd>
      </div>
      <div className="peek-title">{task.title}</div>
      <div className="peek-props">
        <span>
          <StatusIcon s={task.status} />
          {t(STATUS_KEY[task.status])}
        </span>
        {task.priority ? (
          <span>
            <PrioIcon p={task.priority} />
            {t(PRIO_KEY[task.priority])}
          </span>
        ) : null}
        {task.tags.map((k) => (
          <span key={k}>
            <Dot c={m.tagColor(k)} />
            {k}
          </span>
        ))}
        {when ? (
          <span className={m.overdue(task) ? "over" : ""}>
            {I.cal}
            {when}
          </span>
        ) : null}
        <span>
          {I.len}
          {dur(task.length)}
        </span>
      </div>
      {task.notes ? <div className="peek-notes">{notesText(task.notes)}</div> : null}
      {task.checklist.length ? (
        <div className="peek-subs">
          <div className="peek-lab">
            {t("tasks.subtasks")} {done}/{task.checklist.length}
          </div>
          {task.checklist.slice(0, 5).map((it, i) => (
            <div key={i} className={`peek-sub ${it.done ? "on" : ""}`}>
              <span className={`cb ${it.done ? "on" : ""}`} />
              <span className="t">{it.text}</span>
              {it.date ? <span className="d">{longDate(it.date)}</span> : null}
            </div>
          ))}
          {task.checklist.length > 5 ? (
            <div className="peek-more">
              {t("tasks.peek.more", { count: task.checklist.length - 5 })}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

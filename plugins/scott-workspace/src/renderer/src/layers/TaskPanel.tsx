// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/layers/TaskPanel.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// A task opened beside what you're doing (a chat's or an Inbox item's linked task): its whole page in a
// panel on the right, closed with Esc or a click outside, with a way out to the full page.
import type { ReactElement } from "react";
import { idOf } from "../../../shared/types";
import { revealTask } from "../actions";
import { useModel } from "../data";
import { TaskBody } from "../Detail";
import { I, StatusIcon } from "../icons";
import { closeTop } from "../store";
import { useT } from "../../../shared/i18n/react";

const expandIcon = (
  <svg
    width="14"
    height="14"
    viewBox="0 0 14 14"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M8.5 2.5h3v3M11.5 2.5 7.75 6.25M5.5 11.5h-3v-3M2.5 11.5l3.75-3.75" />
  </svg>
);

export function TaskPanel({ id }: { id: string }): ReactElement {
  const t = useT(),
    task = useModel().task(id);
  return (
    <aside
      className="task-panel"
      role="dialog"
      aria-modal="true"
      aria-label={task ? `${idOf(task)} ${task.title}` : t("tasks.task")}
    >
      <div className="task-panel-head">
        {task ? (
          <>
            <StatusIcon s={task.status} />
            <span className="tp-id">{idOf(task)}</span>
          </>
        ) : null}
        <span className="sp" />
        {task ? (
          <button
            type="button"
            className="tp-ib"
            title={t("tasks.panel.fullPage")}
            aria-label={t("tasks.panel.fullPage")}
            onClick={() => (closeTop(), revealTask(task))}
          >
            {expandIcon}
          </button>
        ) : null}
        <button
          type="button"
          className="tp-ib"
          title={`${t("tasks.close")}  Esc`}
          aria-label={t("tasks.close")}
          onClick={closeTop}
        >
          {I.x}
        </button>
      </div>
      {task ? (
        <TaskBody key={task._id} t={task} />
      ) : (
        <div className="empty-state">
          <b>{t("tasks.detail.gone")}</b>
        </div>
      )}
    </aside>
  );
}

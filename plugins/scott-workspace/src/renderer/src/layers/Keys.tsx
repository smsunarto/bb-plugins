// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/layers/Keys.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// The `?` sheet, exactly as in the mockup.
import { Fragment, type ReactElement, type ReactNode } from "react";
import { keyCap } from "../platform";
import { useT } from "../../../shared/i18n/react";

const K = (...ks: string[]) => (
  <>
    {ks.map((k, i) => (
      <kbd key={i}>{keyCap(k)}</kbd>
    ))}
  </>
);

function Col({ title, rows }: { title: string; rows: [string, ReactNode][] }) {
  return (
    <div className="ks">
      <h4>{title}</h4>
      {rows.map(([l, k]) => (
        <div key={l}>
          <span>{l}</span>
          <span>{k}</span>
        </div>
      ))}
    </div>
  );
}

export function Keys(): ReactElement {
  const t = useT();
  return (
    <div className="pop modal keys-sheet">
      <div className="ksh">
        <b>{t("settings.keys")}</b>
        <kbd>esc</kbd>
      </div>
      <div className="ks-grid">
        <Col
          title={t("shell.keys.everywhere")}
          rows={[
            [t("shell.newTask"), K("N")],
            [t("shell.keys.goTasks"), K("T")],
            [t("shell.keys.listBoard"), K("⌘", "B")],
            [t("shell.keys.filter"), K("⇧", "F")],
            [t("shell.undo"), K("⌘", "Z")],
            [t("shell.redo"), K("⇧", "⌘", "Z")],
            [t("shell.keys.close"), K("esc")],
            [t("shell.keys.sheet"), K("?")],
          ]}
        />
        <Col
          title={t("shell.keys.task")}
          rows={[
            [
              t("shell.keys.moveSelection"),
              <Fragment key="jk">
                {K("J")}
                {K("K")}
              </Fragment>,
            ],
            [t("shell.keys.status"), K("S")],
            [t("shell.keys.priority"), K("P")],
            [t("shell.keys.tags"), K("L")],
            [t("shell.keys.schedule"), K("⇧", "D")],
            [t("shell.keys.length"), K("⇧", "E")],
            [t("shell.keys.markDone"), K("S", "D")],
            [t("settings.rename"), K("R")],
            [t("shell.keys.open"), K("↵")],
            [t("tasks.menu.openPanel"), K("⇧", "↵")],
            [t("shell.keys.select"), K("X")],
            [t("shell.keys.selectMore"), K("⇧", "↑↓")],
            [t("shell.keys.selectAll"), K("⌘", "A")],
            [t("settings.delete"), K("⌘", "⌫")],
          ]}
        />
      </div>
    </div>
  );
}

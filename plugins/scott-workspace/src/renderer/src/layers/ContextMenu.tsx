// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/layers/ContextMenu.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// Right-click menu for tasks and sessions, in the task list, board, calendar and sidebar.
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { idOf } from "../../../shared/types";
import {
  addToBlock,
  delSel,
  openBlockPop,
  openSel,
  openSelPanel,
  pickMenu,
  removeFromCalendar,
  renameSel,
  toggleDone,
  type PickKind,
} from "../actions";
import { getModel, useModel } from "../data";
import { I, OwnerFace, PrioIcon, StatusIcon, ProjectIcon } from "../icons";
import { closeTop, getUI, toast } from "../store";
import { keyCap } from "../platform";
import { inSubmenu, subArrow, useSubmenu } from "./Submenu";
import type { Translate } from "../../../shared/i18n";
import { useT } from "../../../shared/i18n/react";
import { Rich } from "./SettingsLanguage";

interface Item {
  label: string;
  icon: ReactNode;
  keys?: string[];
  danger?: boolean;
  run?: () => void;
  /** A value item: its picker opens beside the menu on hover. */
  pick?: PickKind;
}

function items(t: Translate): Item[][] {
  const sel = getUI().sel,
    m = getModel();
  if (!sel) return [];
  if (sel.kind === "block") {
    const b = m.session(sel.id);
    if (!b) return [];
    const ts = m.tasksIn(b),
      allDone = ts.length > 0 && ts.every((task) => task.status === "done");
    return [
      [
        {
          label: t("tasks.menu.editSession"),
          icon: I.pencil,
          keys: ["↵"],
          run: () => openBlockPop(b._id),
        },
        { label: t("tasks.rename"), icon: I.pencil, keys: ["R"], run: renameSel },
        { label: t("tasks.menu.addTasks"), icon: I.plus, keys: ["A"], run: addToBlock },
      ],
      [
        ...(ts.length
          ? [
              {
                label: allDone ? t("tasks.menu.reopenTasks") : t("tasks.menu.doneTasks"),
                icon: I.check,
                keys: ["D"],
                run: toggleDone,
              },
            ]
          : []),
        { label: t("tasks.tag"), icon: I.hash, keys: ["L"], pick: "tags" },
        { label: t("tasks.menu.move"), icon: I.cal, keys: ["H"], pick: "when" },
      ],
      [{ label: t("tasks.menu.deleteSession"), icon: I.x, keys: ["⌫"], danger: true, run: delSel }],
    ];
  }
  const task = m.task(sel.id);
  if (!task) return [];
  const scheduled = !!(task.day || task.sessionId),
    done = task.status === "done";
  return [
    [
      { label: t("tasks.menu.open"), icon: I.enter, keys: ["↵"], run: openSel },
      {
        label: t("tasks.menu.openPanel"),
        icon: I.right,
        keys: ["⇧", "↵"],
        run: openSelPanel,
      },
      { label: t("tasks.rename"), icon: I.pencil, keys: ["R"], run: renameSel },
      {
        label: done ? t("tasks.menu.reopen") : t("tasks.cmd.markDone"),
        icon: I.check,
        keys: ["S", "D"],
        run: toggleDone,
      },
    ],
    [
      {
        label: t("tasks.statusLabel"),
        icon: <StatusIcon s={task.status} />,
        keys: ["S"],
        pick: "status",
      },
      {
        label: t("tasks.priority"),
        icon: <PrioIcon p={task.priority} />,
        keys: ["P"],
        pick: "prio",
      },
      { label: t("tasks.tags"), icon: I.hash, keys: ["L"], pick: "tags" },
      {
        label: t("tasks.project"),
        icon: (
          <ProjectIcon c={m.project(task.project)?.color} icon={m.project(task.project)?.icon} />
        ),
        keys: ["⇧", "P"],
        pick: "project",
      },
      {
        label: t("tasks.owner"),
        icon: task.owner ? <OwnerFace o={task.owner} /> : I.user,
        keys: ["O"],
        pick: "owner",
      },
      {
        label: scheduled ? t("tasks.menu.reschedule") : t("tasks.schedule"),
        icon: I.cal,
        keys: ["⇧", "D"],
        pick: "when",
      },
      { label: t("tasks.length"), icon: I.len, keys: ["⇧", "E"], pick: "len" },
      { label: task.link ? t("tasks.link.edit") : t("tasks.link.add"), icon: I.link, pick: "link" },
    ],
    [
      {
        label: t("tasks.menu.copyId"),
        icon: I.hash,
        run: () => {
          void navigator.clipboard.writeText(idOf(task));
          toast(
            <Rich
              text={t("tasks.toast.copied")}
              parts={{ text: <span className="id">{idOf(task)}</span> }}
            />,
            false,
            "success",
          );
        },
      },
      ...(scheduled
        ? [
            {
              label: t("tasks.session.offCalendar"),
              icon: I.x,
              keys: getUI().page === "cal" ? ["⌫"] : undefined,
              run: removeFromCalendar,
            },
          ]
        : []),
      { label: t("tasks.menu.deleteTask"), icon: I.x, keys: ["⌘", "⌫"], danger: true, run: delSel },
    ],
  ];
}

export function ContextMenu({ x, y }: { x: number; y: number }): ReactElement | null {
  useModel();
  const t = useT();
  const sections = items(t).filter((s) => s.length);
  const flat = sections.flat();
  const [at, setAt] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  const [tall, setTall] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    // Workspace: the box's own size, since the scale-in animation shrinks what getBoundingClientRect reports and a menu
    // just under the screen's height would then overflow it.
    const r = { width: el.offsetWidth, height: el.offsetHeight };
    // Workspace: clear of a phone's safe areas, which styles.css exposes as --ws-sat and --ws-sab.
    const cs = getComputedStyle(el);
    const top = 8 + (parseFloat(cs.getPropertyValue("--ws-sat")) || 0),
      bottom = window.innerHeight - 8 - (parseFloat(cs.getPropertyValue("--ws-sab")) || 0);
    setTall(r.height > bottom - top);
    setPos({
      left: Math.max(8, Math.min(x, window.innerWidth - r.width - 8)),
      top:
        r.height > bottom - top
          ? top
          : y + r.height > bottom && y - r.height >= top
            ? y - r.height
            : Math.max(top, Math.min(y, bottom - r.height)),
    });
  }, [x, y]);

  const sub = useSubmenu({
    box,
    picker: (i) => (flat[i]?.pick ? () => pickMenu(flat[i]!.pick!) : undefined),
    setAt,
    done: closeTop,
  });

  const choose = (i: number) => {
    const it = flat[i];
    if (!it) return;
    if (it.pick) return sub.open(i);
    closeTop();
    it.run?.();
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (inSubmenu(e.target)) return;
      const stop = () => (e.preventDefault(), e.stopImmediatePropagation());
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        stop();
        sub.close();
        setAt((a) => (a + (e.key === "ArrowDown" ? 1 : -1) + flat.length) % flat.length);
      } else if (e.key === "Enter") {
        stop();
        choose(at);
      } else if (e.key === "ArrowRight" && sub.has(at)) {
        stop();
        sub.open(at);
      } else if (!e.metaKey && !e.ctrlKey && !e.altKey && /^[a-z]$/i.test(e.key)) {
        const i = flat.findIndex(
          (it) => it.pick && it.keys?.join("") === (e.shiftKey ? "⇧" : "") + e.key.toUpperCase(),
        );
        if (i < 0) return;
        stop();
        sub.open(i);
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  });

  if (!flat.length) return null;
  let n = -1;
  return (
    <>
      <div
        ref={box}
        className={"pop ctxm" + (tall ? " tall" : "")}
        role="menu"
        style={pos}
        onContextMenu={(e) => e.preventDefault()}
        {...sub.menu}
      >
        {sections.map((s, si) => (
          <div key={si} className="ctx-sec">
            {s.map((it) => {
              const i = ++n;
              return (
                <button
                  key={it.label}
                  type="button"
                  role="menuitem"
                  className={`opt ${i === at ? "on" : ""} ${it.danger ? "danger" : ""}`}
                  {...sub.item(i)}
                  onClick={() => choose(i)}
                >
                  <span className="ci">{it.icon}</span>
                  <span className="lab">{it.label}</span>
                  <span className="keys">
                    {(it.keys ?? []).map((k) => (
                      <kbd key={k}>{keyCap(k)}</kbd>
                    ))}
                  </span>
                  {it.pick ? subArrow : null}
                </button>
              );
            })}
          </div>
        ))}
      </div>
      {sub.card}
    </>
  );
}

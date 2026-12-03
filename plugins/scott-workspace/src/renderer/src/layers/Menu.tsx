// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/layers/Menu.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// The mockup's openMenu(): command menu, pickers and the Display menu share it.
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import { busyRows, useLocked, useModel } from "../data";
import { useDialogText } from "../saver";
import { I } from "../icons";
import { closeTop, type MenuItem, type MenuSpec } from "../store";
import { keyCap } from "../platform";
import { subArrow, useSubmenu } from "./Submenu";
import { useT } from "../../../shared/i18n/react";

const still = () => () => undefined;
const zero = () => 0;

export function Menu({ spec }: { spec: MenuSpec }): ReactElement {
  useModel(); // re-run items() whenever the data changes
  useSyncExternalStore(spec.watch?.subscribe ?? still, spec.watch?.version ?? zero);
  const t = useT();
  // A dialog over a task's text (Add link, rename) keeps what's typed in it (saver.ts useDialogText).
  const typed = useDialogText(spec.keep, spec.text?.initial ?? "");
  const q = typed.q;
  // A menu over a row an Undo or Redo is writing takes no typing until it's done (data.ts useLocked).
  const busy = useLocked(spec.rows);
  const [idx, setIdx] = useState(0);
  const input = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const cur: MenuItem[] = spec.items(q.trim());
  const at = Math.min(idx, Math.max(0, cur.length - 1));
  const sub = useSubmenu({ box, picker: (i) => cur[i]?.submenu, setAt: setIdx, done: closeTop });

  useEffect(() => {
    const r = requestAnimationFrame(() => {
      input.current?.focus();
      if (spec.text) input.current?.select();
    });
    return () => cancelAnimationFrame(r);
  }, []);
  useLayoutEffect(() => {
    const el = input.current;
    if (!spec.text || !el) return;
    el.style.height = "auto";
    el.style.height = el.scrollHeight + "px";
  }, [q]);
  useLayoutEffect(() => {
    list.current?.querySelector(".opt.on")?.scrollIntoView({ block: "nearest" });
  }, [at, q]);
  useEffect(() => spec.onQuery?.(q.trim()), [q]);

  const choose = (i: number) => {
    const o = cur[i];
    if (!o) return;
    if (o.submenu) return sub.open(i);
    if (busyRows(spec)) return;
    if (spec.multi || o.stay) {
      o.run();
      return;
    }
    closeTop();
    // A kept text goes with its write (saver.ts useDialogText); closing first, as any pick does.
    typed.pick(o.run);
  };

  const Field = spec.text ? "textarea" : "input";
  let last: string | undefined;
  const rows: ReactElement[] = [];
  cur.forEach((o, i) => {
    if (o.sec && o.sec !== last) {
      rows.push(
        <div className="sec" key={`s-${i}`}>
          {o.sec}
        </div>,
      );
      last = o.sec;
    }
    rows.push(
      <div
        className={`opt ${i === at ? "on" : ""}`}
        title={o.title}
        key={i}
        {...sub.item(i)}
        onClick={() => choose(i)}
      >
        {spec.multi ? <span className="tick">{o.checked ? I.check : null}</span> : null}
        {o.icon}
        <span className="lab">{o.node ?? o.label}</span>
        {o.sub ? <span className="sub">{o.sub}</span> : null}
        <span className="keys">
          {(o.keys ?? []).map((k, j) => (
            <kbd key={j}>{keyCap(k)}</kbd>
          ))}
        </span>
        {!spec.multi && o.current ? <span className="tick">{I.check}</span> : null}
        {o.submenu ? subArrow : null}
      </div>,
    );
  });

  return (
    <>
      <div
        ref={box}
        {...sub.menu}
        className={`pop ck ${spec.anchor ? "drop" : "modal"} ${spec.search ? "search" : ""} ${spec.touch ? "touch" : ""}`}
        style={
          spec.anchor
            ? { left: spec.anchor.left, top: spec.anchor.top }
            : spec.width
              ? { width: spec.width }
              : undefined
        }
      >
        {spec.ctx && !spec.anchor ? <div className="ctx">{spec.ctx}</div> : null}
        {spec.search ? <span className="ck-glass">{I.search}</span> : null}
        <Field
          ref={input}
          rows={spec.text ? 1 : undefined}
          className={spec.text ? "ck-text" : spec.bare ? "bare" : undefined}
          placeholder={spec.placeholder}
          spellCheck={false}
          readOnly={busy}
          value={q}
          onChange={(e) => {
            typed.set(spec.text ? e.target.value.replace(/\s*\n\s*/g, " ") : e.target.value);
            setIdx(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              sub.close();
              setIdx(Math.min(cur.length - 1, at + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              sub.close();
              setIdx(Math.max(0, at - 1));
            } else if (
              e.key === "ArrowRight" &&
              sub.has(at) &&
              e.currentTarget.selectionStart === q.length
            ) {
              e.preventDefault();
              sub.open(at);
            } else if (e.key === "Enter") {
              e.preventDefault();
              choose(at);
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              // Esc is the one close that lets a kept text go; any other keeps it for next time.
              typed.discard();
              closeTop();
            } else if (spec.numbers && !q && /^[0-9]$/.test(e.key)) {
              const i = cur.findIndex((o) => o.num === +e.key);
              if (i >= 0) {
                e.preventDefault();
                choose(i);
              }
            } else if (spec.letters && !q && /^[a-z]$/i.test(e.key) && !e.metaKey && !e.ctrlKey) {
              const i = cur.findIndex(
                (o) => o.keys?.length === 1 && o.keys[0]!.toLowerCase() === e.key.toLowerCase(),
              );
              if (i >= 0) {
                e.preventDefault();
                choose(i);
              }
            }
          }}
        />
        {spec.chips?.length && !q.trim() ? (
          <div className="ck-chips">
            {spec.chips.map((o) => (
              <button
                key={o.label}
                type="button"
                className="ck-chip"
                onClick={() => void (busyRows(spec) || (closeTop(), o.run()))}
              >
                {o.icon}
                {o.label}
                {o.keys?.length ? <span className="k">{o.keys.join("")}</span> : null}
              </button>
            ))}
          </div>
        ) : null}
        {(spec.text || (spec.search && !q.trim())) && !rows.length ? null : (
          <div className="opts" ref={list}>
            {rows.length ? rows : <div className="empty">{t("shell.cmd.noMatches")}</div>}
          </div>
        )}
      </div>
      {sub.card}
    </>
  );
}

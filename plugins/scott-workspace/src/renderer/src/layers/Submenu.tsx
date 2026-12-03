// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/layers/Submenu.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// The hover card a context menu's value item opens (Tag, Move, Status…), shared by every context menu: a search field
// and checkable rows beside the menu. Multi-value pickers toggle and stay open; single-value pickers apply and close.
import { portalRoot } from "../splitBridge";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { busyRows, useLocked, useModel } from "../data";
import { useDialogText } from "../saver";
import { I } from "../icons";
import { keyCap } from "../platform";
import type { MenuItem, Picker } from "../store";
import { placeSubmenu, SubmenuIntent, type Box, type Side } from "./submenuIntent";
import { useT } from "../../../shared/i18n/react";

export const inSubmenu = (target: EventTarget | null): boolean =>
  !!(target as Element | null)?.closest?.("[data-submenu]");

const boxOf = (el: Element): Box => {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
};

interface Options {
  /** The menu's own element, holding items marked by `item()`. */
  box: RefObject<HTMLElement | null>;
  /** The picker an item opens, if it is a value item. */
  picker: (index: number) => (() => Picker | undefined) | undefined;
  /** Highlight an item in the menu. */
  setAt: (index: number) => void;
  /** A single-value pick was made: close the whole menu. */
  done: () => void;
}

export interface Submenu {
  /** The item whose card shows. */
  shown: number | null;
  has: (index: number) => boolean;
  /** Open an item's card with the keyboard in it (its letter, →, Enter or a click). */
  open: (index: number) => void;
  close: () => void;
  /** Spread on each item. */
  item: (index: number) => {
    "data-mi": number;
    "aria-haspopup"?: "menu";
    "aria-expanded"?: boolean;
    onMouseMove: (e: ReactMouseEvent) => void;
  };
  /** Spread on the menu. */
  menu: { onMouseLeave: () => void };
  /** Render beside the menu. */
  card: ReactElement | null;
}

/** Hover intent, the safe triangle and keyboard entry for one menu's value items, and the card they open. */
export function useSubmenu(opts: Options): Submenu {
  const live = useRef(opts);
  live.current = opts;
  const [shown, setShown] = useState<{ index: number; focus: boolean } | null>(null);
  const placed = useRef<{ box: Box; side: Side } | null>(null);
  const focusNext = useRef(false);
  const [intent] = useState(
    () =>
      new SubmenuIntent(
        {
          open: (index) => {
            placed.current = null;
            setShown(index === null ? null : { index, focus: focusNext.current });
            focusNext.current = false;
          },
          highlight: (index) => live.current.setAt(index),
          card: () => placed.current,
        },
        (index) => !!live.current.picker(index),
      ),
  );
  useEffect(() => () => intent.dispose(), [intent]);
  const has = (index: number) => !!opts.picker(index);
  const open = (index: number) => {
    if (!has(index)) return;
    opts.setAt(index);
    if (intent.shown === index) return setShown({ index, focus: true });
    focusNext.current = true;
    intent.openNow(index);
  };
  const picker = shown ? opts.picker(shown.index) : undefined;
  const back = () => {
    const index = shown?.index;
    intent.close();
    if (index != null) opts.setAt(index);
  };
  return {
    shown: shown?.index ?? null,
    has,
    open,
    close: () => intent.close(),
    item: (index) => ({
      "data-mi": index,
      ...(has(index)
        ? { "aria-haspopup": "menu" as const, "aria-expanded": shown?.index === index }
        : {}),
      onMouseMove: (e) => {
        if (intent.move(index, { x: e.clientX, y: e.clientY })) opts.setAt(index);
      },
    }),
    menu: { onMouseLeave: () => intent.leave() },
    card:
      shown && picker ? (
        <SubmenuCard
          key={shown.index}
          picker={picker}
          focus={shown.focus}
          anchor={() => {
            const menu = opts.box.current,
              trigger = menu?.querySelector(`[data-mi="${shown.index}"]`);
            return menu && trigger ? { menu: boxOf(menu), trigger: boxOf(trigger) } : null;
          }}
          onPlace={(box, side) => (placed.current = { box, side })}
          onEnter={() => intent.enterCard()}
          onBack={back}
          onDone={() => {
            intent.close();
            live.current.done();
          }}
        />
      ) : null,
  };
}

interface CardProps {
  picker: () => Picker | undefined;
  focus: boolean;
  anchor: () => { menu: Box; trigger: Box } | null;
  onPlace: (box: Box, side: Side) => void;
  onEnter: () => void;
  onBack: () => void;
  onDone: () => void;
}

export function SubmenuCard({
  picker,
  focus,
  anchor,
  onPlace,
  onEnter,
  onBack,
  onDone,
}: CardProps): ReactElement | null {
  useModel(); // a toggle redraws its tick
  const t = useT();
  const [spec, setSpec] = useState(picker);
  // The Add link picker keeps what's typed in it, as its own dialog does (saver.ts useDialogText).
  const typed = useDialogText(spec && "items" in spec ? spec.keep : undefined, "");
  const q = typed.q;
  // A card over a row an Undo or Redo is writing takes no typing until it's done, as the menu doesn't (data.ts useLocked).
  const busy = useLocked(spec && "items" in spec ? spec.rows : undefined);
  const [idx, setIdx] = useState(focus ? 0 : -1);
  const [pos, setPos] = useState<{ left: number; top: number; side: Side } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  /** Where the keyboard was before the card took it: it goes back there when the card closes. */
  const before = useRef<HTMLElement | null>(null);
  const takeFocus = () => {
    if (!box.current?.contains(document.activeElement))
      before.current = document.activeElement as HTMLElement | null;
    input.current?.focus({ preventScroll: true });
  };

  useEffect(() => {
    if (!spec || "items" in spec || !spec.ready) return;
    let on = true;
    spec.ready.then(
      () => on && setSpec(picker()),
      () => on && setSpec({ note: t("shell.submenu.loadFailed") }),
    );
    return () => {
      on = false;
    };
  }, [spec]);
  useLayoutEffect(() => {
    const el = box.current,
      at = anchor();
    if (!el || !at) return;
    const next = placeSubmenu(
      at.trigger,
      at.menu,
      { width: el.offsetWidth, height: el.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
    );
    if (!pos || pos.left !== next.left || pos.top !== next.top) setPos(next);
    onPlace(
      {
        left: next.left,
        top: next.top,
        right: next.left + el.offsetWidth,
        bottom: next.top + el.offsetHeight,
      },
      next.side,
    );
  });
  useEffect(() => {
    if (focus) takeFocus();
    return () => {
      const now = document.activeElement;
      if (
        before.current?.isConnected &&
        (!now || now === document.body || box.current?.contains(now))
      )
        before.current.focus({ preventScroll: true });
    };
  }, []);
  useLayoutEffect(() => {
    list.current?.querySelector(".opt.on")?.scrollIntoView?.({ block: "nearest" });
  }, [idx, q]);

  if (!spec) return null;
  const items: MenuItem[] = "items" in spec ? spec.items(q.trim()) : [];
  const at = Math.min(idx, items.length - 1);
  const multi = "items" in spec && !!spec.multi;
  const choose = (i: number) => {
    const o = items[i];
    if (!o) return;
    if ("items" in spec && busyRows(spec)) return;
    if (multi) return void o.run();
    onDone();
    // A kept text goes with its write (saver.ts useDialogText).
    typed.pick(o.run);
  };
  const step = (d: number) =>
    items.length &&
    setIdx(at < 0 ? (d > 0 ? 0 : items.length - 1) : (at + d + items.length) % items.length);

  const onKey = (e: ReactKeyboardEvent) => {
    const k = e.key,
      menu = "items" in spec ? spec : null;
    const letter = (o: MenuItem) =>
      o.keys?.length === 1 && o.keys[0]!.toLowerCase() === k.toLowerCase();
    if (k === "ArrowDown") step(1);
    else if (k === "ArrowUp") step(-1);
    else if (k === "Enter") choose(Math.max(0, at));
    else if (k === "Escape" || (k === "ArrowLeft" && !q)) {
      // Esc is the one close that lets a kept text go; any other keeps it for next time.
      if (k === "Escape") typed.discard();
      onBack();
    } else if (menu?.numbers && !q && /^[0-9]$/.test(k) && items.some((o) => o.num === +k))
      choose(items.findIndex((o) => o.num === +k));
    else if (
      menu?.letters &&
      !q &&
      /^[a-z]$/i.test(k) &&
      !e.metaKey &&
      !e.ctrlKey &&
      items.some(letter)
    )
      choose(items.findIndex(letter));
    else if (k !== "Tab") return;
    e.preventDefault();
    e.stopPropagation();
    e.nativeEvent.stopImmediatePropagation();
  };

  let last: string | undefined;
  const rows: ReactElement[] = [];
  items.forEach((o, i) => {
    if (o.sec && o.sec !== last)
      rows.push(
        <div className="sec" key={`s-${i}`}>
          {o.sec}
        </div>,
      );
    last = o.sec;
    rows.push(
      <div
        key={i}
        role={multi ? "menuitemcheckbox" : "menuitemradio"}
        aria-checked={multi ? !!o.checked : !!o.current}
        className={`opt ${i === at ? "on" : ""}`}
        style={o.indent ? { paddingLeft: 10 + o.indent * 14 } : undefined}
        onMouseMove={() => i !== at && setIdx(i)}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => choose(i)}
      >
        {multi ? (
          <span className={`cbx ${o.checked ? "on" : ""}`}>{o.checked ? I.check : null}</span>
        ) : null}
        {o.icon ? <span className="ci">{o.icon}</span> : null}
        <span className="lab">{o.node ?? o.label}</span>
        {o.sub ? <span className="sub">{o.sub}</span> : null}
        {!q && o.keys?.length ? (
          <span className="keys">
            {o.keys.map((k, j) => (
              <kbd key={j}>{keyCap(k)}</kbd>
            ))}
          </span>
        ) : null}
        {!multi && o.current ? <span className="ctx-check">{I.check}</span> : null}
      </div>,
    );
  });

  return createPortal(
    <div
      ref={box}
      data-submenu=""
      className={`pop ctxm ctx-card ${pos?.side === "left" ? "flip" : ""}`}
      role="menu"
      style={pos ? { left: pos.left, top: pos.top } : { left: -9999, top: 0 }}
      onMouseEnter={() => {
        onEnter();
        takeFocus();
      }}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={onKey}
    >
      {"items" in spec ? (
        <>
          <input
            ref={input}
            className="ctx-q"
            placeholder={spec.placeholder}
            spellCheck={false}
            readOnly={busy}
            value={q}
            onChange={(e) => {
              typed.set(e.target.value);
              setIdx(0);
            }}
          />
          <div className="opts" ref={list}>
            {rows.length ? rows : <div className="ctx-none">{t("shell.cmd.noMatches")}</div>}
          </div>
        </>
      ) : (
        <div className="ctx-none">{spec.note}</div>
      )}
    </div>,
    portalRoot(),
  );
}

/** The chevron a value item shows after its keys. */
export const subArrow = (
  <span className="ctx-more" aria-hidden="true">
    {I.right}
  </span>
);

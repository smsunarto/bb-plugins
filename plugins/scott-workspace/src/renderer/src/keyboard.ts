// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/keyboard.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// The mockup's keyboard map, plus closing popovers on outside clicks. In bb it listens only while the Workspace page
// is mounted (the page calls installKeyboard), and only to keys aimed at the page: bb owns ⌘K, ⌘J, ⌘\\, ⌘, and the
// account keys, and Workspace has no calendar, inbox or agents to jump to.
import { getModel } from "./data";
import {
  openProject,
  delSel,
  goPage,
  moveSel,
  openQuick,
  openSel,
  openSelPanel,
  pick,
  renameSel,
  renameSubtask,
  showKeys,
  toggleLayout,
  togglePick,
  extendPick,
  clearPicks,
  pickAll,
  copyId,
  boardStep,
  openFilters,
  undo,
  redo,
  pickSubtaskDate,
  pickSubtaskStatus,
  pickSubtaskOwner,
} from "./actions";
import { closeTop, getUI, layerOpen, pushLayer, setUI, topLayer } from "./store";
import { goBack } from "./Tabs";
import { inTextField } from "./textField";
import { pcKeys } from "./platform";
import { PAGE_ROOT } from "./splitBridge";

/** A key or click meant for the Workspace page: on the page or its layers, or with nothing in particular focused. */
const forPage = (target: EventTarget | null): boolean =>
  target === document.body ||
  target === document.documentElement ||
  (typeof (target as Element | null)?.closest === "function" &&
    !!(target as Element).closest(PAGE_ROOT));

let gPending = 0;

const HOVER_KEYS = new Set([
  "s",
  "p",
  "P",
  "l",
  "h",
  "D",
  "E",
  "d",
  "r",
  "a",
  "x",
  "o",
  "Enter",
  "Backspace",
  "Delete",
]);

/** A single-key command acts on the task or session under the pointer. */
function targetHovered() {
  const hovered = [...document.querySelectorAll("[data-task]:hover, [data-block]:hover")];
  const el = hovered[hovered.length - 1] as HTMLElement | undefined;
  if (!el) return;
  const sel = el.dataset.task
    ? { kind: "task" as const, id: el.dataset.task }
    : el.dataset.block
      ? { kind: "block" as const, id: el.dataset.block }
      : null;
  const cur = getUI().sel;
  if (sel && (cur?.kind !== sel.kind || cur.id !== sel.id)) setUI({ sel });
}

function onKeyDown(e: KeyboardEvent) {
  if (e.defaultPrevented || e.isComposing || !forPage(e.target)) return;
  const k = e.key,
    mod = e.metaKey || e.ctrlKey;
  const inField = inTextField(e.target);
  if (k === "Escape") {
    const ui = getUI();
    if (!layerOpen() && !inField && !ui.picked.length && ui.page !== "task" && !ui.sel) return;
    e.preventDefault();
    if (layerOpen()) {
      closeTop();
      return;
    }
    if (inField) {
      (e.target as HTMLElement).blur();
      return;
    }
    if (ui.picked.length) return clearPicks();
    if (ui.page === "task") return goBack();
    if (ui.sel) setUI({ sel: null });
    return;
  }
  const top = topLayer();
  const undoKey = mod && !e.shiftKey && k.toLowerCase() === "z";
  // ⇧⌘Z, and off a Mac Ctrl+Shift+Z or Ctrl+Y.
  const redoKey =
    mod &&
    ((e.shiftKey && k.toLowerCase() === "z") ||
      (pcKeys && e.ctrlKey && !e.shiftKey && k.toLowerCase() === "y"));
  // Workspace: the Tags sheet is yoji's Settings page as a modal, and its delete dialog offers ⌘Z, so undo works there.
  if (top && top.kind === "modal" && !(top.type === "tags" && (undoKey || redoKey))) return;
  if (inField) return;
  if (undoKey || redoKey) {
    e.preventDefault();
    if (undoKey) undo();
    else redo();
    return;
  }
  if (getUI().page === "settings") return;
  if (e.shiftKey && !mod && !e.altKey && /^Digit[1-9]$/.test(e.code)) {
    const p = getModel().projects[Number(e.code.slice(5)) - 1];
    if (p) {
      e.preventDefault();
      openProject(p._id);
    }
    return;
  }
  if (k === "r" && !mod) {
    const sub = [...document.querySelectorAll<HTMLElement>("[data-subtask]:hover")].at(-1)?.dataset
      .subtask;
    if (sub) {
      e.preventDefault();
      const at = sub.lastIndexOf(":");
      return renameSubtask(sub.slice(0, at), Number(sub.slice(at + 1)));
    }
  }
  if (k === "Enter" && e.shiftKey && !mod) {
    e.preventDefault();
    if (!getUI().picked.length) targetHovered();
    return openSelPanel();
  }
  if (HOVER_KEYS.has(k) && !getUI().picked.length) targetHovered();
  if (k === " " && !mod) {
    e.preventDefault();
    if (!e.repeat) {
      targetHovered();
      const sel = getUI().sel;
      if (sel?.kind === "task" && getUI().page === "tasks") setUI({ peek: sel.id });
    }
    return;
  }
  if (mod && k.toLowerCase() === "a" && getUI().page === "tasks") {
    e.preventDefault();
    pickAll();
    return;
  }
  if (mod && k === ".") {
    e.preventDefault();
    copyId(e.shiftKey);
    return;
  }
  if (
    (k === "ArrowUp" || k === "ArrowDown") &&
    e.shiftKey &&
    !mod &&
    !e.altKey &&
    getUI().page === "tasks"
  ) {
    e.preventDefault();
    extendPick(k === "ArrowUp" ? -1 : 1);
    return;
  }
  if (
    (k === "ArrowLeft" || k === "ArrowRight") &&
    !mod &&
    boardStep(k === "ArrowLeft" ? -1 : 1, e.shiftKey)
  ) {
    e.preventDefault();
    return;
  }
  if (mod && k.toLowerCase() === "b") {
    e.preventDefault();
    toggleLayout();
    return;
  }
  if (mod && k === "Backspace") {
    e.preventDefault();
    delSel();
    return;
  }
  if (mod || e.altKey) return;
  if (gPending && Date.now() - gPending < 1200) {
    gPending = 0;
    if (k === "t") {
      e.preventDefault();
      setUI({ tag: null });
      goPage("tasks");
      return;
    }
  }
  if (k === "g") {
    gPending = Date.now();
    return;
  }
  if (k === "F") {
    e.preventDefault();
    if (!e.repeat) openFilters();
    return;
  }
  const map: Record<string, () => void> = {
    n: () => openQuick(),
    j: () => moveSel(1),
    k: () => moveSel(-1),
    ArrowDown: () => moveSel(1),
    ArrowUp: () => moveSel(-1),
    Enter: openSel,
    s: () => {
      const sub = [...document.querySelectorAll<HTMLElement>("[data-subtask]:hover")].pop()?.dataset
        .subtask;
      if (!sub || getUI().picked.length) return pick("status");
      const at = sub.lastIndexOf(":");
      pickSubtaskStatus(sub.slice(0, at), Number(sub.slice(at + 1)));
    },
    p: () => pick("prio"),
    l: () => pick("tags"),
    h: () => pick("when"),
    D: () => {
      const sub = [...document.querySelectorAll<HTMLElement>("[data-subtask]:hover")].pop()?.dataset
        .subtask;
      if (!sub || getUI().picked.length) return pick("when");
      const [id, i] = sub.split(":");
      pickSubtaskDate(id, Number(i));
    },
    P: () => pick("project"),
    o: () => {
      const sub = [...document.querySelectorAll<HTMLElement>("[data-subtask]:hover")].pop()?.dataset
        .subtask;
      if (getUI().picked.length) return pick("owner");
      if (!sub) return getUI().sel?.kind === "task" ? pick("owner") : undefined;
      const at = sub.lastIndexOf(":");
      pickSubtaskOwner(sub.slice(0, at), Number(sub.slice(at + 1)));
    },
    E: () => pick("len"),
    r: renameSel,
    t: () => {
      setUI({ tag: null });
      goPage("tasks");
    },
    x: () => {
      const el = [
        ...document.querySelectorAll<HTMLElement>("[data-subtask]:hover, [data-task]:hover"),
      ].pop();
      togglePick(el?.dataset.subtask ?? el?.dataset.task);
    },
    "?": showKeys,
  };
  const f = map[k];
  if (f) {
    e.preventDefault();
    f();
  }
}

function onPointerDown(e: PointerEvent) {
  const top = topLayer();
  if (!top || top.kind === "modal") return;
  const t = e.target as Element;
  if (t.closest(".bpop, .dpop, .ctxm")) return;
  if (top.type === "display" && t.closest(".dispbtn")) return;
  if (top.type === "bpop" && t.closest(`.blk[data-block="${top.id}"]`)) return;
  closeTop();
}

function onKeyUp(e: KeyboardEvent) {
  if ((e.type === "blur" || e.key === " ") && getUI().peek) setUI({ peek: null });
}

function onContextMenu(e: MouseEvent) {
  const t = e.target as Element;
  if (!forPage(t) || t.closest("input,textarea,[contenteditable]")) return;
  const el = t.closest<HTMLElement>("[data-task], [data-block]");
  if (!el || el.closest(".pop")) return;
  e.preventDefault();
  while (topLayer()) closeTop();
  const sel = el.dataset.task
    ? { kind: "task" as const, id: el.dataset.task }
    : { kind: "block" as const, id: el.dataset.block! };
  setUI({ sel });
  pushLayer({ kind: "popover", type: "ctx", x: e.clientX, y: e.clientY });
}

/**
 * Focus rings show only after the keyboard moves focus (yoji's input mode). Chromium also rings a button you clicked
 * as soon as any key is pressed, so a hotkey would ring the control clicked before. The page root carries
 * `data-pointer` from the last click until a key moves focus (Tab, or arrows and J/K moving it in a menu or list), and
 * `data-input` naming the last input; styles.css gates rings and keyboard-opened popover motion on them. The listeners
 * sit on the root, capture phase, so only input aimed at the page counts. Returns the uninstaller.
 */
export function installInputMode(root: HTMLElement): () => void {
  let keyMoved = false;
  let settle: ReturnType<typeof setTimeout> | undefined;
  const onInput = (e: Event): void => {
    const key = e.type === "keydown";
    root.dataset.input = key ? "key" : "pointer";
    if (!key) return void (root.dataset.pointer = "");
    if ((e as KeyboardEvent).key === "Tab") delete root.dataset.pointer;
    keyMoved = true;
    clearTimeout(settle);
    settle = setTimeout(() => (keyMoved = false));
  };
  const onFocusIn = (e: FocusEvent): void => {
    if (keyMoved && !inTextField(e.target)) delete root.dataset.pointer;
  };
  root.addEventListener("keydown", onInput, true);
  root.addEventListener("pointerdown", onInput, true);
  root.addEventListener("focusin", onFocusIn, true);
  return () => {
    clearTimeout(settle);
    root.removeEventListener("keydown", onInput, true);
    root.removeEventListener("pointerdown", onInput, true);
    root.removeEventListener("focusin", onFocusIn, true);
  };
}

export function installKeyboard(): () => void {
  document.addEventListener("keydown", onKeyDown);
  document.addEventListener("contextmenu", onContextMenu);
  document.addEventListener("keyup", onKeyUp);
  globalThis.addEventListener?.("blur", onKeyUp as unknown as EventListener);
  document.addEventListener("pointerdown", onPointerDown, true);
  return () => {
    document.removeEventListener("keydown", onKeyDown);
    document.removeEventListener("contextmenu", onContextMenu);
    document.removeEventListener("keyup", onKeyUp);
    globalThis.removeEventListener?.("blur", onKeyUp as unknown as EventListener);
    document.removeEventListener("pointerdown", onPointerDown, true);
  };
}

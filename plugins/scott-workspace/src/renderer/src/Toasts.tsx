// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/Toasts.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
} from "react";
import { I } from "./icons";
import { useWritesOut } from "./data";
import { closeToast, dismissToast, setToastsPaused, useUI, type Toast } from "./store";
import { useT } from "../../shared/i18n/react";

/** Half the widest a toast gets (max-width 512 px in styles.css). */
const TOAST_HALF_WIDTH = 256;

/**
 * A notice about kept text: its message over the text, one line each, selectable, the whole of both on hover and opened
 * in place by a click or tap anywhere on them.
 */
function AboutMessage({ msg, text }: { msg: Toast["msg"]; text: string }): ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <span
      className={`toast-message toast-stack ${open ? "open" : ""}`}
      role="button"
      tabIndex={0}
      aria-expanded={open}
      onClick={() => {
        // A drag that selected some of the text isn't a click to open or close it.
        if (!window.getSelection()?.toString()) setOpen((o) => !o);
      }}
      onKeyDown={(e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        setOpen((o) => !o);
      }}
    >
      <span className="toast-line" title={typeof msg === "string" ? msg : undefined}>
        {msg}
      </span>
      <span className="toast-about" title={text}>
        {text}
      </span>
    </span>
  );
}

function ToastCard({ note, depth }: { note: Toast; depth: number }): ReactElement {
  const start = useRef<{ x: number; y: number } | null>(null);
  const t = useT();
  // Undo waits for every write of the page's to be answered.
  const writesOut = useWritesOut();
  return (
    <div
      className={`toast-slot ${note.leaving ? "leaving" : ""}`}
      style={{ "--depth": depth } as CSSProperties}
    >
      <div
        className={`toast ${note.tone}`}
        role={note.tone === "error" ? "alert" : "status"}
        aria-atomic="true"
        onPointerDown={(e) => {
          // A press on a button or on the kept text (to select or open it) isn't the start of a swipe.
          if ((e.target as HTMLElement).closest("button, .toast-stack")) return;
          start.current = { x: e.clientX, y: e.clientY };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerUp={(e) => {
          if (
            start.current &&
            Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > 44
          )
            closeToast(note.id);
          start.current = null;
        }}
        onPointerCancel={() => {
          start.current = null;
        }}
      >
        {note.tone !== "info" ? (
          <span className="toast-mark" aria-hidden="true">
            {note.tone === "success" ? I.check : I.x}
          </span>
        ) : null}
        {note.about ? (
          <AboutMessage msg={note.msg} text={note.about.text} />
        ) : (
          <span
            className="toast-message"
            title={typeof note.msg === "string" ? note.msg : undefined}
          >
            {note.msg}
          </span>
        )}
        {note.undoable && note.onUndo ? (
          <button
            className="toast-action"
            disabled={writesOut}
            onClick={() => {
              dismissToast(note.id);
              void note.onUndo?.();
            }}
          >
            {t("shell.undo")}
          </button>
        ) : null}
        {note.action ? (
          <button
            className="toast-action"
            onClick={() => {
              dismissToast(note.id);
              note.action?.run();
            }}
          >
            {note.action.label}
          </button>
        ) : null}
        <button
          className="toast-dismiss"
          aria-label={t("shell.toast.dismiss")}
          onClick={() => closeToast(note.id)}
        >
          {I.x}
        </button>
      </div>
    </div>
  );
}

export function Toasts(): ReactElement {
  const { toasts } = useUI();
  const [center, setCenter] = useState<number | null>(null);
  useEffect(() => {
    const panel = document.querySelector(".panel");
    if (!panel) return;
    const measure = () => {
      const bounds = panel.getBoundingClientRect();
      setCenter(bounds.left + bounds.width / 2);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    window.addEventListener("resize", measure);
    measure();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
  /**
   * The toasts' bottom edge: 28 px up, or 12 px over a composer or the Tasks bulk bar in their column, so a toast never
   * covers the box you're typing in or its buttons. Measured while toasts show, and again when a composer grows or the window resizes.
   */
  const [bottom, setBottom] = useState<number | null>(null);
  const showing = toasts.length > 0;
  useLayoutEffect(() => {
    if (!showing) return;
    const composers = () => [...document.querySelectorAll<HTMLElement>(".ibx-reply, .bulk")];
    const measure = () => {
      const mid = center ?? window.innerWidth / 2,
        half = TOAST_HALF_WIDTH;
      const tops = composers()
        .map((c) => c.getBoundingClientRect())
        .filter(
          (r) =>
            r.width > 0 &&
            r.left < mid + half &&
            r.right > mid - half &&
            r.bottom > window.innerHeight - 160,
        )
        .map((r) => r.top);
      setBottom(tops.length ? Math.round(window.innerHeight - Math.min(...tops) + 12) : null);
    };
    measure();
    const observer = new ResizeObserver(measure);
    for (const c of composers()) observer.observe(c);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [showing, center]);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const t = useT();
  const paused = hovered || focused;
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => setToastsPaused(paused), [paused]);
  useEffect(() => {
    const el = ref.current;
    if (!el?.matches(":hover")) setHovered(false);
    if (!el?.contains(document.activeElement)) setFocused(false);
  }, [toasts]);
  useEffect(() => {
    const away = () => setHovered(false);
    window.addEventListener("blur", away);
    return () => window.removeEventListener("blur", away);
  }, []);
  return (
    <div
      ref={ref}
      id="toasts"
      style={{
        ...(center === null ? {} : { left: center }),
        ...(bottom === null ? {} : { bottom }),
      }}
      className={paused ? "expanded" : ""}
      aria-label={t("settings.notifications")}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false);
      }}
    >
      {[...toasts].reverse().map((note, depth) => (
        <ToastCard key={note.id} note={note} depth={depth} />
      ))}
    </div>
  );
}

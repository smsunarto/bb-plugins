// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/DatePicker.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// Date picker: a quiet chip that opens a calendar popover with quick picks.
import { portalRoot } from "./splitBridge";
import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";
import {
  addDays,
  capitalize,
  dayLabel,
  dkey,
  dow,
  fromKey,
  monthYearParts,
  todayKey,
  weekCol,
  weekDays,
} from "../../shared/time";
import type { DateTone } from "../../shared/rowMeta";
import { I } from "./icons";
import { useT } from "../../shared/i18n/react";

interface Props {
  value: string;
  onChange: (key: string) => void;
  label: string;
  placeholder?: string;
  className?: string;
  tone?: DateTone;
}

export function DatePicker({
  value,
  onChange,
  label,
  placeholder,
  className = "",
  tone,
}: Props): ReactElement {
  const t = useT();
  placeholder ??= t("tasks.date.set");
  const btn = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        ref={btn}
        type="button"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-value={value}
        className={`dp-chip ${value ? "set" : ""} ${tone ?? (value && value < todayKey() ? "over" : "")} ${className}`}
        onClick={() => setOpen((o) => !o)}
      >
        {tone === "late" ? I.calX : I.cal}
        {(value || placeholder) && <span>{value ? dayLabel(value) : placeholder}</span>}
      </button>
      {open && btn.current ? (
        <Calendar
          anchor={btn.current}
          value={value}
          onPick={(k) => {
            onChange(k);
            setOpen(false);
            btn.current?.focus();
          }}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

/** The picker's calendar popover on its own, for a date shown some other way; `container` is where it renders (default the body), and `required` drops Clear date. */
export function Calendar({
  anchor,
  value,
  onPick,
  onClose,
  container,
  required,
}: {
  anchor: HTMLElement;
  value: string;
  onPick: (k: string) => void;
  onClose: () => void;
  container?: Element | null;
  required?: boolean;
}): ReactElement {
  const t = useT();
  const root = useRef<HTMLDivElement>(null);
  const today = todayKey();
  const [focus, setFocus] = useState(value || today);
  const [month, setMonth] = useState(() => {
    const d = fromKey(value || today);
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });
  const [pos, setPos] = useState({ left: 0, top: 0 });
  useLayoutEffect(() => {
    const r = anchor.getBoundingClientRect(),
      w = 264,
      h = root.current?.offsetHeight ?? 340;
    const top = r.bottom + h + 8 < window.innerHeight ? r.bottom + 6 : Math.max(8, r.top - h - 6);
    setPos({ left: Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8)), top });
  }, [anchor]);
  useEffect(() => {
    root.current?.querySelector<HTMLElement>(".dp-day.focus")?.focus();
  }, [focus]);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node) && !anchor.contains(e.target as Node))
        onClose();
    };
    document.addEventListener("pointerdown", down, true);
    return () => document.removeEventListener("pointerdown", down, true);
  }, [anchor, onClose]);

  const move = (n: number) => {
    const d = addDays(fromKey(focus), n);
    setFocus(dkey(d));
    setMonth(new Date(d.getFullYear(), d.getMonth(), 1));
  };
  const start = addDays(month, -weekCol(month));
  const days = Array.from({ length: 42 }, (_, i) => addDays(start, i));
  const quick: [string, string][] = [
    [t("time.today"), today],
    [t("time.tomorrow"), dkey(addDays(new Date(), 1))],
    [t("tasks.quick.nextWeek"), dkey(addDays(new Date(), 7 - dow(new Date())))],
  ];

  return createPortal(
    <div
      ref={root}
      className="pop dp"
      role="dialog"
      aria-label={t("tasks.date.choose")}
      style={pos}
      onKeyDown={(e) => {
        e.stopPropagation();
        const k = e.key;
        if (k === "Escape") return (onClose(), anchor.focus());
        const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[k];
        if (step) return (e.preventDefault(), move(step));
        if (k === "Enter" && (e.target as HTMLElement).classList.contains("dp-day"))
          return (e.preventDefault(), onPick(focus));
      }}
    >
      <div className="dp-quick">
        {quick.map(([l, k]) => (
          <button
            key={l}
            type="button"
            className={value === k ? "on" : ""}
            onClick={() => onPick(k)}
          >
            {l}
          </button>
        ))}
      </div>
      <div className="dp-head">
        <b>
          {monthYearParts(month).map((p, i) =>
            p.type === "year" ? <span key={i}>{p.value}</span> : i ? p.value : capitalize(p.value),
          )}
        </b>
        <button
          type="button"
          className="ib"
          aria-label={t("tasks.date.prevMonth")}
          onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}
        >
          {I.left}
        </button>
        <button
          type="button"
          className="ib"
          aria-label={t("tasks.date.nextMonth")}
          onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}
        >
          {I.right}
        </button>
      </div>
      <div className="dp-grid" role="grid">
        {weekDays().map((d, i) => (
          <span key={d} className={`dp-dow ${dow(days[i]) >= 5 ? "we" : ""}`}>
            {d.slice(0, 2)}
          </span>
        ))}
        {days.map((d) => {
          const k = dkey(d);
          return (
            <button
              key={k}
              type="button"
              tabIndex={k === focus ? 0 : -1}
              aria-label={k}
              aria-pressed={k === value}
              className={`dp-day ${k === focus ? "focus" : ""} ${k === value ? "sel" : ""} ${k === today ? "today" : ""} ${d.getMonth() !== month.getMonth() ? "out" : ""} ${dow(d) >= 5 ? "we" : ""} ${k < today ? "past" : ""}`}
              onClick={() => onPick(k)}
            >
              {d.getDate()}
            </button>
          );
        })}
      </div>
      {value && !required ? (
        <div className="dp-foot">
          <button type="button" onClick={() => onPick("")}>
            {t("tasks.when.clear")}
          </button>
        </div>
      ) : null}
    </div>,
    container ?? portalRoot(),
  );
}

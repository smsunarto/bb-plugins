// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/layers/Display.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// The Display popover: layout cards, grouping and ordering, filters and row properties.
import type { ReactElement, ReactNode } from "react";
import { goPage, openTrash } from "../actions";
import type { Key } from "../../../shared/i18n";
import { useT } from "../../../shared/i18n/react";
import {
  DEFAULT_PREFS,
  getUI,
  setUI,
  useUI,
  type Display as DisplayProps,
  type Grouping,
  type Layout,
  type Ordering,
} from "../store";

const ListArt = (
  <svg width="40" height="28" viewBox="0 0 40 28" aria-hidden="true">
    {[3, 12, 21].map((y) => (
      <g key={y}>
        <circle cx="5" cy={y + 2} r="2.2" fill="none" stroke="currentColor" strokeWidth="1.4" />
        <rect
          x="11"
          y={y + 0.8}
          width={y === 21 ? 18 : 26}
          height="2.6"
          rx="1.3"
          fill="currentColor"
        />
      </g>
    ))}
  </svg>
);

const BoardArt = (
  <svg width="40" height="28" viewBox="0 0 40 28" aria-hidden="true">
    {[1, 14.5, 28].map((x, i) => (
      <g key={x}>
        <rect x={x} y="1" width="11" height="9" rx="2.4" fill="currentColor" />
        {i < 2 ? (
          <rect x={x} y="12.5" width="11" height="9" rx="2.4" fill="currentColor" opacity=".55" />
        ) : null}
      </g>
    ))}
  </svg>
);

const LAYOUTS: { id: Layout; name: Key; art: ReactNode; hint: Key }[] = [
  { id: "list", name: "tasks.layout.list", art: ListArt, hint: "tasks.display.listHint" },
  { id: "board", name: "tasks.layout.board", art: BoardArt, hint: "tasks.display.boardHint" },
];

const GROUPINGS: [Grouping, Key][] = [
  ["status", "tasks.statusLabel"],
  ["when", "tasks.when"],
  ["priority", "tasks.priority"],
  ["tag", "tasks.tag"],
  ["project", "tasks.project"],
  ["none", "tasks.display.noGrouping"],
];

const ORDERINGS: [Ordering, Key][] = [
  ["when", "tasks.when"],
  ["priority", "tasks.priority"],
  ["created", "tasks.detail.created"],
  ["updated", "tasks.display.updated"],
  ["title", "tasks.display.title"],
];

const PROPS: [keyof DisplayProps, Key][] = [
  ["id", "tasks.display.id"],
  ["prio", "tasks.priority"],
  ["tags", "tasks.tags"],
  ["project", "tasks.project"],
  ["when", "tasks.when"],
  ["due", "tasks.display.deadline"],
  ["length", "tasks.length"],
];

function Select<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: [T, Key][];
  onChange: (v: T) => void;
  label: string;
}) {
  const t = useT();
  return (
    <select
      className="dsel"
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value as T)}
    >
      {options.map(([v, l]) => (
        <option key={v} value={v}>
          {t(l)}
        </option>
      ))}
    </select>
  );
}

function Switch({
  on,
  onChange,
  label,
}: {
  on: boolean;
  onChange: (v: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      className={`tog ${on ? "on" : ""}`}
      onClick={() => onChange(!on)}
    >
      <i />
    </button>
  );
}

const Row = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="drow">
    <span className="dk">{label}</span>
    {children}
  </div>
);

export function DisplayPop({ right, top }: { right: number; top: number }): ReactElement {
  const ui = useUI(),
    t = useT();
  const isDefault = (Object.keys(DEFAULT_PREFS) as (keyof typeof DEFAULT_PREFS)[]).every(
    (k) => JSON.stringify(ui[k]) === JSON.stringify(DEFAULT_PREFS[k]),
  );
  return (
    <div
      className="pop dpop"
      style={{ right, top }}
      role="dialog"
      aria-label={t("tasks.display.options")}
    >
      <div className="dlayouts" role="radiogroup" aria-label={t("tasks.layout")}>
        {LAYOUTS.map((l) => {
          const on = ui.page === "tasks" && ui.layout === l.id;
          return (
            <button
              key={l.id}
              type="button"
              role="radio"
              aria-checked={on}
              className={`dlay ${on ? "on" : ""}`}
              onClick={() => {
                setUI({ layout: l.id });
                if (getUI().page !== "tasks") goPage("tasks");
              }}
            >
              <span className="art">{l.art}</span>
              <span className="nm">{t(l.name)}</span>
              <span className="hint">{t(l.hint)}</span>
            </button>
          );
        })}
      </div>
      <div className="dsec2">
        <Row label={t("tasks.display.grouping")}>
          <Select
            label={t("tasks.display.grouping")}
            value={ui.group}
            options={GROUPINGS}
            onChange={(group) => setUI({ group })}
          />
        </Row>
        <Row label={t("tasks.display.ordering")}>
          <Select
            label={t("tasks.display.ordering")}
            value={ui.order}
            options={ORDERINGS}
            onChange={(order) => setUI({ order })}
          />
        </Row>
        <Row label={t("tasks.display.showEmpty")}>
          <Switch
            label={t("tasks.display.showEmpty")}
            on={ui.showEmpty}
            onChange={(showEmpty) => setUI({ showEmpty })}
          />
        </Row>
        {ui.layout === "list" ? (
          <Row label={t("tasks.display.showSubtasks")}>
            <Switch
              label={t("tasks.display.showSubtasks")}
              on={ui.showSubtasks}
              onChange={(showSubtasks) => setUI({ showSubtasks })}
            />
          </Row>
        ) : null}
        {ui.layout === "list" ? (
          <Row label={t("tasks.display.rowHeight")}>
            <div className="seg">
              {(["compact", "comfortable"] as const).map((d) => (
                <button
                  key={d}
                  type="button"
                  className={ui.density === d ? "on" : ""}
                  onClick={() => setUI({ density: d })}
                >
                  {d === "compact" ? t("tasks.display.compact") : t("tasks.display.comfortable")}
                </button>
              ))}
            </div>
          </Row>
        ) : null}
      </div>
      <div className="dsec2">
        <div className="dk">{t("tasks.display.properties")}</div>
        <div className="dprops">
          {PROPS.map(([k, label]) => (
            <button
              key={k}
              type="button"
              aria-pressed={ui.display[k]}
              className={`dprop ${ui.display[k] ? "on" : ""}`}
              onClick={() => setUI((s) => ({ display: { ...s.display, [k]: !s.display[k] } }))}
            >
              {t(label)}
            </button>
          ))}
        </div>
      </div>
      <div className="dfoot2">
        <button type="button" className="linkbtn" onClick={() => void openTrash()}>
          {t("tasks.trash.open")}
        </button>
        <button
          type="button"
          className="linkbtn"
          disabled={isDefault}
          onClick={() => setUI({ ...DEFAULT_PREFS })}
        >
          {t("tasks.display.reset")}
        </button>
      </div>
    </div>
  );
}

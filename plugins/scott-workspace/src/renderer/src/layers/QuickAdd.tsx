// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/layers/QuickAdd.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// Quick add, in the app (C) and in the global window (compact). Ported from openQuick().
import { portalRoot } from "../splitBridge";
import { createPortal } from "react-dom";
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from "react";
import { highlight, parseDateOnly, parseLen } from "../../../shared/parse";
import type { Person } from "../integrationsData";
import type { Model } from "../../../shared/model";
import {
  addDays,
  dayLabel,
  dkey,
  dur,
  longDate,
  match,
  mondayOf,
  todayKey,
  trunc,
} from "../../../shared/time";
import { integrationError } from "../integrationsData";
import { PREFIX, PRIO_KEY, STATUS_KEY, STATUSES } from "../../../shared/types";
import type { Key, Translate } from "../../../shared/i18n";
import { useT } from "../../../shared/i18n/react";
import { Rich } from "./SettingsLanguage";
import { loadOwners, ownerItems, ownerOf, projectItems, showCreated } from "../actions";
import { act, getModel, latestUndo, useModel } from "../data";
import { Dot, I, OwnerFace, PrioIcon, ProjectIcon, StatusIcon } from "../icons";
import { getUI, toast, type MenuItem, type QuickDraft } from "../store";
import {
  keptSubtasks,
  quickAddOperation,
  resolveQuickAdd,
  withDraftDate,
  type QuickAddChoices,
  type QuickAddValues,
  type SuggestedSubtask,
} from "../../../shared/quickAdd";
import { DatePicker } from "../DatePicker";
import { overviewTab } from "../../../shared/tasksModel";
import "./QuickAdd.css";

type PickerKind = keyof QuickAddChoices;

const PICKERS: Record<PickerKind, { label: Key; placeholder: Key }> = {
  status: { label: "tasks.statusLabel", placeholder: "tasks.status.change" },
  priority: { label: "tasks.priority", placeholder: "tasks.prio.set" },
  tags: { label: "tasks.tags", placeholder: "tasks.quick.findTags" },
  length: { label: "tasks.length", placeholder: "tasks.len.task" },
  when: { label: "tasks.when", placeholder: "tasks.quick.typeDate" },
  project: { label: "tasks.project", placeholder: "tasks.project.moveTo" },
  owner: { label: "tasks.owner", placeholder: "tasks.owner.set" },
};

/** Choices only the pickers set, so Reset (back to the typed value) doesn't apply. */
const PICKED_ONLY = new Set<PickerKind>(["project", "owner"]);

interface Chip {
  key: PickerKind | "link";
  label: string;
  on: boolean;
  qc: string;
  node: ReactNode;
}

function chipsData(m: Model, p: QuickAddValues, t: Translate): Chip[] {
  const chips: Chip[] = [];
  const add = (key: Chip["key"], label: string, on: boolean, qc: string, node: ReactNode) =>
    chips.push({ key, label, on, qc, node });
  const named = (name: Key, value: string) => t("tasks.quick.chipValue", { name: t(name), value });
  add(
    "status",
    named("tasks.statusLabel", t(STATUS_KEY[p.status])),
    true,
    "var(--text-2)",
    <>
      <StatusIcon s={p.status} />
      {t(STATUS_KEY[p.status])}
    </>,
  );
  add(
    "priority",
    named("tasks.priority", t(PRIO_KEY[p.priority] ?? PRIO_KEY[0])),
    !!p.priority,
    p.priority === 1 ? "var(--orange)" : "var(--text-2)",
    p.priority ? (
      <>
        <PrioIcon p={p.priority} />
        {t(PRIO_KEY[p.priority] ?? PRIO_KEY[0])}
      </>
    ) : (
      <>
        <PrioIcon p={0} />
        {t("tasks.priority")}
      </>
    ),
  );
  add(
    "tags",
    named("tasks.tags", p.tags.join(", ") || t("tasks.quick.none")),
    p.tags.length > 0,
    p.tags.length ? m.tagColor(p.tags[0]) : "var(--text-2)",
    p.tags.length ? (
      p.tags.map((k, i) => (
        <Fragment key={k}>
          {i ? "\u00a0\u00a0" : null}
          <Dot c={m.tagColor(k)} />
          {k}
        </Fragment>
      ))
    ) : (
      <>
        {I.hash}
        {t("tasks.tag")}
      </>
    ),
  );
  add(
    "length",
    named("tasks.length", dur(p.length || 60)),
    !!p.length,
    "var(--text-2)",
    <>
      {I.len}
      {p.length ? dur(p.length) : t("tasks.length")}
    </>,
  );
  let when: ReactNode = (
      <>
        {I.cal}
        {t("tasks.when")}
      </>
    ),
    whenLabel = t("tasks.group.unscheduled"),
    won = false;
  const b = m.session(p.sessionId);
  if (b) {
    whenLabel = dayLabel(b.day);
    when = (
      <>
        {I.cal}
        {whenLabel}
      </>
    );
    won = true;
  } else if (p.sessionId) {
    whenLabel = t("tasks.quick.sessionGone");
    when = (
      <>
        {I.cal}
        {whenLabel}
      </>
    );
    won = true;
  } else if (p.day) {
    whenLabel = dayLabel(p.day);
    when = (
      <>
        {I.cal}
        {whenLabel}
      </>
    );
    won = true;
  }
  add("when", named("tasks.when", whenLabel), won, "var(--acc)", when);
  const project = m.project(p.project);
  add(
    "project",
    named("tasks.project", project?.name ?? t("tasks.quick.none")),
    !!project,
    project?.color ?? "var(--text-2)",
    project ? (
      <>
        <ProjectIcon c={project.color} icon={project.icon} />
        {project.name}
      </>
    ) : (
      <>
        <ProjectIcon />
        {t("tasks.project")}
      </>
    ),
  );
  add(
    "owner",
    `${named("tasks.owner", p.owner?.name ?? t("tasks.quick.none"))}  O`,
    !!p.owner,
    "var(--text-2)",
    p.owner ? (
      <>
        <OwnerFace o={p.owner} />
        {p.owner.name}
      </>
    ) : (
      <>
        {I.user}
        {t("tasks.owner")}
      </>
    ),
  );
  if (p.link)
    add(
      "link",
      p.link,
      true,
      m.tagColor("website"),
      <>
        {I.link}
        {trunc(p.link.replace(/^https?:\/\/(www\.)?/, ""), 26)}
      </>,
    );
  return chips;
}

interface PickerOption {
  key: string;
  label: string;
  icon: ReactNode;
  sub?: string;
  selected: boolean;
  choose: () => void;
}

function QuickAddPicker({
  kind,
  id,
  m,
  value,
  choices,
  anchor,
  onChange,
  onClose,
}: {
  kind: PickerKind;
  anchor: HTMLElement | null | undefined;
  id: string;
  m: Model;
  value: QuickAddValues;
  choices: QuickAddChoices;
  onChange: (change: QuickAddChoices) => void;
  onClose: () => void;
}): ReactElement {
  const t = useT();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const session = m.session(value.sessionId);
  const [date, setDate] = useState(session?.day || value.day || todayKey());
  const [people, setPeople] = useState<Person[] | null>(null);
  const [peopleError, setPeopleError] = useState("");
  useEffect(() => {
    if (kind === "owner")
      loadOwners().then(setPeople, (e: unknown) => setPeopleError(integrationError(e)));
  }, [kind]);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const [spot, setSpot] = useState<{ left: number; top: number } | null>(null);
  const q = query.trim(),
    label = t(PICKERS[kind].label),
    placeholder = t(PICKERS[kind].placeholder);
  const options: PickerOption[] = [];
  const choose = (change: QuickAddChoices) => {
    onChange(change);
    if (kind !== "tags") onClose();
  };

  if (kind === "status") {
    STATUSES.map(([status]) => [status, t(STATUS_KEY[status])] as const)
      .filter(([, name]) => match(name, q))
      .forEach(([status, name]) => {
        options.push({
          key: status,
          label: name,
          icon: <StatusIcon s={status} />,
          selected: value.status === status,
          choose: () => choose({ status }),
        });
      });
  } else if (kind === "priority") {
    PRIO_KEY.map((k) => t(k)).forEach((name, priority) => {
      if (match(name, q))
        options.push({
          key: String(priority),
          label: name,
          icon: <PrioIcon p={priority} />,
          selected: value.priority === priority,
          choose: () => choose({ priority }),
        });
    });
  } else if (kind === "tags") {
    m.tagNames
      .filter((name) => match(name, q))
      .forEach((name) => {
        options.push({
          key: `tag-${name}`,
          label: name,
          icon: <Dot c={m.tagColor(name)} />,
          selected: value.tags.includes(name),
          choose: () =>
            choose({
              tags: value.tags.includes(name)
                ? value.tags.filter((tag) => tag !== name)
                : [...value.tags, name],
            }),
        });
      });
    if (match(`${t("tasks.quick.noTags")} clear`, q))
      options.push({
        key: "clear",
        label: t("tasks.quick.noTags"),
        icon: I.x,
        selected: value.tags.length === 0,
        choose: () => choose({ tags: [] }),
      });
  } else if (kind === "length") {
    const lengths = [15, 30, 45, 60, 90, 120, 180, 240],
      custom = parseLen(q);
    if (custom && !lengths.includes(custom)) lengths.unshift(custom);
    lengths
      .filter((length) => !q || length === custom || match(dur(length), q))
      .forEach((length) => {
        options.push({
          key: String(length),
          label: dur(length),
          icon: I.len,
          selected: (value.length || 60) === length,
          choose: () => choose({ length }),
        });
      });
  } else if (kind === "project" || kind === "owner") {
    const items: MenuItem[] =
      kind === "project"
        ? projectItems(
            q,
            (project) => (m.project(value.project) ? (value.project ?? null) : null) === project,
            (project) => choose({ project }),
          )
        : ownerItems(
            q,
            people ?? [],
            !!value.owner,
            (person) => value.owner?.id === person.id,
            (person) => choose({ owner: ownerOf(person) ?? null }),
          );
    items.forEach((item, i) =>
      options.push({
        key: `${i}-${item.label}`,
        label: item.label,
        icon: item.icon,
        selected: !!item.current,
        choose: item.run,
      }),
    );
  } else {
    const parsed = q ? parseDateOnly(q) : null;
    if (parsed)
      options.push({
        key: "parsed",
        label: longDate(parsed),
        icon: I.enter,
        selected: !value.sessionId && value.day === parsed,
        choose: () => choose({ when: { sessionId: null, day: parsed, time: null } }),
      });
    const days = Array.from({ length: 7 }, (_, i) => ({
      day: dkey(addDays(new Date(), i)),
      label:
        i === 0
          ? t("time.today")
          : i === 1
            ? t("time.tomorrow")
            : longDate(dkey(addDays(new Date(), i))),
    }));
    days.push({ label: t("tasks.quick.nextWeek"), day: dkey(addDays(mondayOf(new Date()), 7)) });
    days
      .filter((day) => match(day.label, q))
      .forEach((day) => {
        options.push({
          key: day.label,
          label: day.label,
          icon: I.cal,
          selected: (session?.day ?? value.day) === day.day,
          choose: () => choose({ when: { sessionId: null, day: day.day, time: null } }),
        });
      });
    if (match(`${t("tasks.group.unscheduled")} clear remove`, q))
      options.push({
        key: "clear",
        label: t("tasks.group.unscheduled"),
        icon: I.x,
        selected: !value.day && !value.sessionId,
        choose: () => choose({ when: { sessionId: null, day: null, time: null } }),
      });
  }

  const at = Math.min(index, Math.max(0, options.length - 1));
  const manual = choices[kind] !== undefined && !PICKED_ONLY.has(kind),
    wide = kind === "when";
  useLayoutEffect(() => void (spot && input.current?.focus()), [!!spot]);
  useLayoutEffect(() => {
    list.current?.querySelector(".opt.on")?.scrollIntoView({ block: "nearest" });
  }, [at, query]);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el || !anchor) return;
    const a = anchor.getBoundingClientRect(),
      h = el.offsetHeight;
    const below = a.bottom + 6 + h <= window.innerHeight - 8;
    setSpot({
      left: Math.max(8, Math.min(a.left, window.innerWidth - el.offsetWidth - 8)),
      top: below ? a.bottom + 6 : Math.max(8, a.top - 6 - h),
    });
  }, [anchor]);

  return createPortal(
    <div
      ref={root}
      className={`qpicker ${wide ? "wide" : ""}`}
      role="dialog"
      id={id}
      aria-label={label}
      style={spot ? { left: spot.left, top: spot.top } : { visibility: "hidden" }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div className="qpicker-top">
        <input
          ref={input}
          className="qpicker-search"
          role="combobox"
          aria-label={t("tasks.quick.options", { name: label })}
          aria-expanded="true"
          aria-autocomplete="list"
          aria-controls={`${id}-options`}
          aria-activedescendant={options.length ? `${id}-option-${at}` : undefined}
          autoComplete="off"
          spellCheck={false}
          placeholder={placeholder}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setIndex(0);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              setIndex(
                Math.max(0, Math.min(options.length - 1, at + (e.key === "ArrowDown" ? 1 : -1))),
              );
            } else if (e.key === "Enter") {
              e.preventDefault();
              options[at]?.choose();
            }
          }}
        />
        {manual ? (
          <button
            type="button"
            className="qpicker-reset"
            title={kind === "status" ? t("tasks.quick.defaultStatus") : t("tasks.quick.typedValue")}
            onClick={() => {
              onChange({ [kind]: undefined });
              onClose();
            }}
          >
            {t("tasks.quick.reset")}
          </button>
        ) : null}
      </div>
      {wide ? (
        <form
          className="qpicker-fields"
          onSubmit={(e) => {
            e.preventDefault();
            if (!date) return;
            choose({ when: { sessionId: null, day: date, time: null } });
          }}
        >
          <DatePicker
            label={t("tasks.date")}
            placeholder={t("tasks.quick.pickDate")}
            className="set"
            value={date}
            onChange={setDate}
          />
          <span className="sp" />
          <button type="submit" className="btn" disabled={!date}>
            {t("tasks.quick.setSchedule")}
          </button>
        </form>
      ) : null}
      {kind === "status" && value.sessionId ? (
        <div className="qpicker-note">{t("tasks.quick.sessionTodo")}</div>
      ) : null}
      <div
        ref={list}
        className="qpicker-body"
        id={`${id}-options`}
        role="listbox"
        aria-label={label}
        aria-multiselectable={kind === "tags" || undefined}
      >
        {options.map((option, i) => (
          <button
            type="button"
            role="option"
            id={`${id}-option-${i}`}
            key={option.key}
            tabIndex={-1}
            aria-selected={option.selected}
            className={`opt ${i === at ? "on" : ""}`}
            onMouseMove={() => setIndex(i)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={option.choose}
          >
            {option.icon}
            <span className="lab">{option.label}</span>
            {option.sub ? <span className="sub">{option.sub}</span> : null}
            <span className="tick">{option.selected ? I.check : null}</span>
          </button>
        ))}
        {!options.length ? (
          <div className="empty" role="status">
            {kind === "owner" && !people
              ? peopleError || t("tasks.owner.loading")
              : t("tasks.quick.noMatches")}
          </div>
        ) : null}
      </div>
    </div>,
    portalRoot(),
  );
}

export function QuickAdd({
  status = "todo",
  compact = false,
  draft,
  project: inProject,
  onClose,
}: {
  status?: string;
  compact?: boolean;
  draft?: QuickDraft;
  project?: string | null;
  onClose: () => void;
}): ReactElement {
  const m = useModel(),
    t = useT();
  const st = STATUSES.find(([key]) => key === status)?.[0] ?? "todo";
  const [text, setText] = useState(draft?.title ?? "");
  const [notes, setNotes] = useState(draft?.notes ?? "");
  const [more, setMore] = useState(false);
  const [choices, setChoices] = useState<QuickAddChoices>(() => {
    const ui = getUI(),
      model = getModel(),
      here = inProject !== undefined ? inProject : ui.project || overviewTab(model, ui);
    const project = !compact && !draft && ui.page === "tasks" && model.project(here) ? here : null;
    return withDraftDate(project ? { project } : {}, draft?.due);
  });
  const [drafting, setDrafting] = useState(!!draft?.pending);
  const [subs, setSubs] = useState<SuggestedSubtask[]>([]);
  const typed = useRef({ title: false, notes: false }),
    ai = useRef<"claude" | undefined>(undefined);
  const [picker, setPicker] = useState<PickerKind | null>(null);
  const [error, setError] = useState("");
  const id = useId();
  const inp = useRef<HTMLTextAreaElement>(null);
  const hl = useRef<HTMLDivElement>(null);
  const notesEl = useRef<HTMLTextAreaElement>(null);
  const triggers = useRef<Partial<Record<PickerKind, HTMLButtonElement | null>>>({});
  const prevOn = useRef(new Set(["status"]));
  const resolved = resolveQuickAdd(text, m, choices, st);
  const p = draft?.link && !resolved.link ? { ...resolved, link: draft.link } : resolved;
  const chips = chipsData(m, p, t);
  const fresh = new Set(chips.filter((c) => c.on && !prevOn.current.has(c.key)).map((c) => c.key));

  useEffect(() => {
    prevOn.current = new Set(chips.filter((c) => c.on).map((c) => c.key));
  });
  useEffect(() => {
    const r = requestAnimationFrame(() => {
      inp.current?.focus();
      if (draft) inp.current?.select();
    });
    let live = true;
    draft?.pending?.then((d) => {
      if (!live) return;
      setDrafting(false);
      if (!typed.current.title) setText(d.title);
      if (!typed.current.notes) setNotes(d.notes);
      if (!typed.current.title || !typed.current.notes) ai.current = d.aiDraft;
      setSubs((d.subtasks ?? []).map((text) => ({ text, on: true })));
      setChoices((c) => withDraftDate(c, d.due));
      requestAnimationFrame(() => document.activeElement === inp.current && inp.current?.select());
    });
    return () => {
      live = false;
      cancelAnimationFrame(r);
    };
  }, []);
  useLayoutEffect(() => {
    const box = hl.current?.parentElement;
    if (box && hl.current) box.style.height = Math.max(32, hl.current.offsetHeight) + "px";
    const n = notesEl.current;
    if (n) {
      n.style.height = "auto";
      n.style.height = n.scrollHeight + "px";
    }
  });

  const closePicker = () => {
    setPicker(null);
    if (picker) triggers.current[picker]?.focus();
  };
  const create = () => {
    const model = getModel(),
      parsed = resolveQuickAdd(text, model, choices, st);
    const q = draft?.link && !parsed.link ? { ...parsed, link: draft.link } : parsed;
    if (!q.title) {
      inp.current?.focus();
      return;
    }
    if (q.sessionId && !model.session(q.sessionId)) {
      setError(t("tasks.quick.sessionGoneError"));
      setPicker("when");
      return;
    }
    const num = model.nextNum;
    const op = quickAddOperation(q, compact ? "" : notes);
    if (ai.current) op.task.aiDraft = ai.current;
    // Workspace has no calendar: a typed time keeps its day and drops the time.
    delete op.time;
    const checklist = keptSubtasks(subs);
    if (checklist.length) op.task.checklist = checklist;
    if (!model.project(op.task.project)) delete op.task.project;
    const pending = act(op);
    const undoThis = latestUndo();
    const now = getModel(),
      task = now.tasks.find((x) => x.num === num);
    const when = task ? now.whenLabel(task) : "";
    toast(
      <Rich
        text={when ? t("tasks.toast.createdWhen", { when }) : t("tasks.toast.created")}
        parts={{ id: <span className="id">{`${PREFIX}-${num}`}</span> }}
      />,
      undoThis,
    );
    if (more) {
      ai.current = undefined;
      setText("");
      setNotes("");
      setSubs([]);
      setChoices((c) => ({ project: c.project, owner: c.owner }));
      setPicker(null);
      setError("");
      prevOn.current = new Set(["status"]);
      inp.current?.focus();
    } else onClose();
    void pending.then((r) => {
      if (!r) return;
      if (!compact && r.taskId) showCreated(r.taskId);
      if (r.taskId) draft?.onCreated?.(r.taskId);
    });
  };

  return (
    <div
      className={`pop modal qa ${compact ? "compact" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${id}-title`}
      onPointerDown={(e) => {
        if (picker && !(e.target as Element).closest(".qpicker, [data-quick-picker]"))
          setPicker(null);
      }}
      onFocusCapture={(e) => {
        if (picker && !(e.target as Element).closest(".qpicker, [data-quick-picker]"))
          setPicker(null);
      }}
      onKeyDown={(e) => {
        if (e.defaultPrevented || e.nativeEvent.isComposing) return;
        if (e.key === "Tab") {
          const fields = [
            ...e.currentTarget.querySelectorAll<HTMLElement>(
              'button:not(:disabled):not([tabindex="-1"]),input:not(:disabled),textarea',
            ),
          ];
          const first = fields[0],
            last = fields.at(-1);
          if (e.shiftKey && e.target === first) {
            e.preventDefault();
            last?.focus();
          } else if (!e.shiftKey && e.target === last) {
            e.preventDefault();
            first?.focus();
          }
        } else if (
          e.key === "Enter" &&
          !picker &&
          (e.target === inp.current || ((e.metaKey || e.ctrlKey) && e.target === notesEl.current))
        ) {
          e.preventDefault();
          create();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          if (picker) closePicker();
          else onClose();
        } else if (
          !picker &&
          !e.metaKey &&
          !e.ctrlKey &&
          !e.altKey &&
          !(e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement) &&
          (e.key === "o" || e.key === "P")
        ) {
          e.preventDefault();
          setPicker(e.key === "o" ? "owner" : "project");
        }
      }}
    >
      <div className="qhead">
        <span className="crumb">
          {I.plus}
          <span id={`${id}-title`}>{t("tasks.newTask")}</span>
          <span className="id">{`${PREFIX}-${m.nextNum}`}</span>
        </span>
        <span className="sp" />
        {compact ? <span>{t("tasks.quick.anyApp")}</span> : null}
        <button type="button" className="qx" aria-label={t("tasks.close")} onClick={onClose}>
          {I.x}
        </button>
      </div>
      <div className="qin">
        <div className="hl" ref={hl}>
          {highlight(text, p.marks).map((s, i) =>
            s.c ? (
              <mark key={i} style={{ "--m": s.c } as CSSProperties}>
                {s.text}
              </mark>
            ) : (
              <Fragment key={i}>{s.text}</Fragment>
            ),
          )}
          {"\u200b"}
        </div>
        <textarea
          ref={inp}
          rows={1}
          aria-label={t("tasks.taskTitle")}
          placeholder={drafting ? t("tasks.quick.drafting") : t("tasks.quick.titleHint")}
          spellCheck={false}
          value={text}
          onChange={(e) => {
            typed.current.title = true;
            setText(e.target.value.replace(/\s*\n\s*/g, " "));
          }}
        />
      </div>
      {compact ? null : (
        <textarea
          ref={notesEl}
          className="qnotes"
          aria-label={t("tasks.quick.description")}
          rows={1}
          placeholder={t("tasks.detail.descriptionHint")}
          value={notes}
          onChange={(e) => {
            typed.current.notes = true;
            setNotes(e.target.value);
          }}
        />
      )}
      {subs.length ? (
        <div className="qsubs" role="group" aria-label={t("tasks.quick.suggested")}>
          <div className="qsubs-lab">{t("tasks.quick.suggested")}</div>
          {subs.map((x, i) => (
            <div key={i} className={`qsub ${x.on ? "on" : ""}`}>
              <button
                type="button"
                role="checkbox"
                aria-checked={x.on}
                aria-label={t("tasks.quick.keepSubtask", { n: i + 1 })}
                className="qsub-check"
                onClick={() =>
                  setSubs((list) => list.map((y, j) => (j === i ? { ...y, on: !y.on } : y)))
                }
              >
                {x.on ? I.check : null}
              </button>
              <input
                className="qsub-text"
                aria-label={t("tasks.quick.subtaskN", { n: i + 1 })}
                spellCheck={false}
                value={x.text}
                onChange={(e) => {
                  const text = e.target.value;
                  setSubs((list) => list.map((y, j) => (j === i ? { ...y, text } : y)));
                }}
              />
              <button
                type="button"
                className="qsub-x"
                aria-label={t("tasks.quick.removeSubtask", { n: i + 1 })}
                onClick={() => setSubs((list) => list.filter((_, j) => j !== i))}
              >
                {I.x}
              </button>
            </div>
          ))}
        </div>
      ) : null}
      <div className="qchips">
        {chips.map((c) => {
          const className = `qc ${c.on ? "on" : "off"} ${fresh.has(c.key) ? "fresh" : ""}`;
          const style = { "--qc": c.qc } as CSSProperties;
          if (c.key === "link")
            return (
              <span key={c.key} className={className} style={style} title={c.label}>
                <span className="qc-content">{c.node}</span>
              </span>
            );
          const kind = c.key,
            manual = choices[kind] !== undefined && !PICKED_ONLY.has(kind);
          const label = manual ? t("tasks.quick.chipManual", { label: c.label }) : c.label;
          return (
            <button
              key={kind}
              ref={(el) => {
                triggers.current[kind] = el;
              }}
              type="button"
              className={className}
              style={style}
              title={c.label}
              aria-label={label}
              aria-haspopup="dialog"
              aria-expanded={picker === kind}
              aria-controls={picker === kind ? `${id}-picker` : undefined}
              data-quick-picker={kind}
              onClick={() => (picker === kind ? closePicker() : setPicker(kind))}
            >
              <span className="qc-content">{c.node}</span>
            </button>
          );
        })}
      </div>
      {(choices.status ?? st) === "backlog" && p.sessionId ? (
        <div className="qpicker-note" role="status">
          {t("tasks.quick.backlogToTodo")}
        </div>
      ) : null}
      {error ? (
        <div className="qpicker-note" role="alert">
          {error}
        </div>
      ) : null}
      {picker ? (
        <QuickAddPicker
          key={picker}
          kind={picker}
          id={`${id}-picker`}
          m={m}
          value={p}
          choices={choices}
          anchor={triggers.current[picker]}
          onChange={(change) => {
            setChoices((current) => ({ ...current, ...change }));
            setError("");
          }}
          onClose={closePicker}
        />
      ) : null}
      <div className="qfoot">
        <button
          type="button"
          role="switch"
          aria-checked={more}
          className={`tog ${more ? "on" : ""}`}
          onClick={() => {
            setMore(!more);
            inp.current?.focus();
          }}
        >
          <i />
          {t("tasks.quick.createMore")}
        </button>
        <button type="button" className="btn pri" onClick={create}>
          {t("tasks.quick.create")}
        </button>
      </div>
    </div>
  );
}

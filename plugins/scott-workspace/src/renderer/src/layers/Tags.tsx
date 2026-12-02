// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/layers/Settings.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how. yoji's Settings page is cut, so its Tags section stands alone as a sheet over
// the Tasks view: create, rename, recolour, reorder and delete tags. Sessions are gone, so delete counts tasks only.
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { createTag, deleteTag, moveTag, recolorTag, renameTag, TAG_COLORS } from "../actions";
import { useModel } from "../data";
import { I } from "../icons";
import { keyCap } from "../platform";
import { closeTop, toast } from "../store";
import { useT } from "../../../shared/i18n/react";
import "./Tags.css";

const grip = (
  <svg width="10" height="14" viewBox="0 0 10 14">
    {[3, 7, 11].map((y) => (
      <g key={y} fill="currentColor">
        <circle cx="3" cy={y} r="1" />
        <circle cx="7" cy={y} r="1" />
      </g>
    ))}
  </svg>
);

function Head({
  title,
  desc,
  children,
}: {
  title: string;
  desc: string;
  children?: ReactNode;
}): ReactElement {
  return (
    <header className="st-ph">
      <div>
        <h1>{title}</h1>
        <p>{desc}</p>
      </div>
      {children}
    </header>
  );
}

function NameField({
  initial,
  placeholder,
  label,
  onCommit,
  onCancel,
}: {
  initial: string;
  placeholder: string;
  label: string;
  onCommit: (v: string) => Promise<string | null>;
  onCancel: () => void;
}): ReactElement {
  const ref = useRef<HTMLInputElement>(null);
  const state = useRef<"idle" | "busy" | "done">("idle");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const submit = async (v: string, blurred: boolean) => {
    if (state.current !== "idle") return;
    state.current = "busy";
    const err = await onCommit(v);
    if (!err) {
      state.current = "done";
      return;
    }
    if (!blurred) {
      state.current = "idle";
      return setError(err);
    }
    state.current = "done";
    toast(err, false, "error");
    onCancel();
  };
  return (
    <div className="st-nf">
      <input
        ref={ref}
        className={`st-in ${error ? "bad" : ""}`}
        defaultValue={initial}
        placeholder={placeholder}
        aria-label={label}
        aria-invalid={!!error}
        spellCheck={false}
        maxLength={48}
        onChange={() => error && setError(null)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") void submit(e.currentTarget.value, false);
          if (e.key === "Escape" && state.current === "idle") {
            state.current = "done";
            onCancel();
          }
        }}
        onBlur={(e) => void submit(e.currentTarget.value, true)}
      />
      {error ? <span className="st-nf-err">{error}</span> : null}
    </div>
  );
}

function ColorPop({
  anchor,
  current,
  onPick,
  onClose,
}: {
  anchor: DOMRect;
  current: string;
  onPick: (c: string) => void;
  onClose: () => void;
}): ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const t = useT();
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const below = anchor.bottom + 6 + height <= window.innerHeight - 8;
    setPos({
      left: Math.max(8, Math.min(anchor.left - 6, window.innerWidth - width - 8)),
      top: below ? anchor.bottom + 6 : anchor.top - 6 - height,
    });
    el.focus();
  }, [anchor]);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    document.addEventListener("pointerdown", down, true);
    return () => document.removeEventListener("pointerdown", down, true);
  }, [onClose]);
  return (
    <div
      ref={ref}
      // Workspace: drawn beside the sheet rather than in it, since the sheet's transform would move a fixed box.
      className="st st-pop"
      role="listbox"
      aria-label={t("settings.tags.color")}
      tabIndex={-1}
      style={{ left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? "visible" : "hidden" }}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      {TAG_COLORS.map((c, i) => (
        <button
          key={c}
          role="option"
          aria-selected={c === current}
          aria-label={t("settings.tags.colorN", { n: i + 1 })}
          className={`st-swatch ${c === current ? "on" : ""}`}
          style={{ ["--c" as string]: c }}
          onClick={() => onPick(c)}
        />
      ))}
    </div>
  );
}

function ConfirmDelete({
  name,
  tasks,
  onConfirm,
  onCancel,
}: {
  name: string;
  tasks: number;
  onConfirm: () => void;
  onCancel: () => void;
}): ReactElement {
  const ok = useRef<HTMLButtonElement>(null);
  const t = useT();
  useEffect(() => {
    ok.current?.focus();
  }, []);
  const uses = tasks ? t("settings.tags.removeTasks", { count: tasks }) : t("settings.tags.unused");
  return (
    <div
      className="st-confirm"
      onPointerDown={(e) => e.target === e.currentTarget && onCancel()}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }}
    >
      <div
        className="st-dialog"
        role="alertdialog"
        aria-label={t("settings.tags.deleteLabel", { name })}
      >
        <h2>{t("settings.tags.deleteTitle", { name })}</h2>
        <p>
          {uses} {t("settings.tags.undoKey", { key: keyCap("⌘Z") })}
        </p>
        <div className="st-dialog-f">
          <button className="btn ghost" onClick={onCancel}>
            {t("settings.cancel")}
          </button>
          <button ref={ok} className="btn st-danger" onClick={onConfirm}>
            {t("settings.delete")}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Where a dragged tag lands: the id it goes before (null: last), or undefined when it stays where it is, as when it's
 * dropped on itself or next to where it already sits.
 */
export function dropBefore(
  tags: readonly { _id: string }[],
  drag: string,
  drop: { id: string; after: boolean },
): string | null | undefined {
  // Workspace: a tag dropped on itself stays put (yoji's lookup missed it and sent it to an end).
  if (drop.id === drag) return undefined;
  const rest = tags.filter((g) => g._id !== drag);
  const before = rest[rest.findIndex((g) => g._id === drop.id) + (drop.after ? 1 : 0)]?._id ?? null;
  const was = tags[tags.findIndex((g) => g._id === drag) + 1]?._id ?? null;
  return before === was ? undefined : before;
}

/** The Tags sheet: one row per tag with its colour, name and task count. */
export function Tags(): ReactElement {
  const m = useModel();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [picking, setPicking] = useState<{ id: string; rect: DOMRect } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [drag, setDrag] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; after: boolean } | null>(null);
  const t = useT();
  const counts = new Map<string, number>();
  for (const task of m.tasks) for (const g of task.tags) counts.set(g, (counts.get(g) ?? 0) + 1);
  const picked = m.tags.find((g) => g._id === picking?.id);
  const doomed = m.tags.find((g) => g._id === deleting);

  const finishDrag = () => {
    setDrag(null);
    setDrop(null);
  };
  const dropOn = () => {
    const to = drag && drop ? dropBefore(m.tags, drag, drop) : undefined;
    finishDrag();
    if (to !== undefined) void moveTag(drag!, to);
  };

  return (
    <>
      <div className="pop modal st tags-sheet" role="dialog" aria-label={t("tasks.tags")}>
        <Head title={t("tasks.tags")} desc={t("settings.tags.desc")}>
          <span className="st-head-acts">
            <button className="btn" onClick={() => setAdding(true)}>
              {I.plus}
              {t("settings.tags.new")}
            </button>
            <button className="btn ghost" aria-label={t("tasks.tags.close")} onClick={closeTop}>
              {I.x}
            </button>
          </span>
        </Head>
        <div
          className="st-card st-tags"
          onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setDrop(null)}
        >
          <div className="st-th">
            <span>{t("settings.tags.name")}</span>
            <span>{t("settings.tags.tasks")}</span>
          </div>
          {m.tags.map((g) => (
            <div
              key={g._id}
              className={`st-tr ${drag === g._id ? "drag" : ""} ${drop?.id === g._id ? (drop.after ? "drop-after" : "drop-before") : ""}`}
              draggable={editing !== g._id}
              onDragStart={(e) => {
                e.dataTransfer.setData("text/yoji-tag", g._id);
                e.dataTransfer.effectAllowed = "move";
                setDrag(g._id);
              }}
              onDragOver={(e) => {
                if (!drag) return;
                if (drag === g._id) {
                  if (drop) setDrop(null);
                  return;
                }
                e.preventDefault();
                const r = e.currentTarget.getBoundingClientRect(),
                  after = e.clientY > r.top + r.height / 2;
                if (drop?.id !== g._id || drop.after !== after) setDrop({ id: g._id, after });
              }}
              onDrop={(e) => {
                e.preventDefault();
                dropOn();
              }}
              onDragEnd={finishDrag}
            >
              <button
                className="st-grip"
                aria-label={t("settings.tags.reorder", { name: g.name })}
                onKeyDown={(e) => {
                  if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
                  e.preventDefault();
                  const i = m.tags.findIndex((x) => x._id === g._id);
                  if (e.key === "ArrowUp" && i > 0) void moveTag(g._id, m.tags[i - 1]._id);
                  if (e.key === "ArrowDown" && i < m.tags.length - 1)
                    void moveTag(g._id, m.tags[i + 2]?._id ?? null);
                }}
              >
                {grip}
              </button>
              <button
                className="st-dot"
                aria-label={t("settings.tags.colorOf", { name: g.name })}
                aria-haspopup="listbox"
                style={{ ["--c" as string]: g.color }}
                onClick={(e) =>
                  setPicking(
                    picking?.id === g._id
                      ? null
                      : { id: g._id, rect: e.currentTarget.getBoundingClientRect() },
                  )
                }
              />
              {editing === g._id ? (
                <NameField
                  initial={g.name}
                  placeholder={t("settings.tags.placeholder")}
                  label={t("settings.tags.renameName", { name: g.name })}
                  onCancel={() => setEditing(null)}
                  onCommit={async (v) => {
                    if (!v.trim()) {
                      setEditing(null);
                      return null;
                    }
                    const r = await renameTag(g._id, v);
                    if (!r.error) setEditing(null);
                    return r.error;
                  }}
                />
              ) : (
                <span
                  className="st-name"
                  // Workspace: a role, so the focusable name reads as the rename control it is.
                  role="button"
                  tabIndex={0}
                  title={t("settings.tags.renameHint")}
                  onDoubleClick={() => setEditing(g._id)}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter") return;
                    e.preventDefault();
                    setEditing(g._id);
                  }}
                >
                  {g.name}
                </span>
              )}
              <span className="st-count">{counts.get(g.name) ?? 0}</span>
              <span className="st-acts">
                <button
                  className="ib"
                  title={t("settings.rename")}
                  aria-label={t("settings.tags.renameName", { name: g.name })}
                  onClick={() => setEditing(g._id)}
                >
                  {I.pencil}
                </button>
                <button
                  className="ib"
                  title={t("settings.delete")}
                  aria-label={t("settings.tags.deleteName", { name: g.name })}
                  onClick={() => setDeleting(g._id)}
                >
                  {I.trash}
                </button>
              </span>
            </div>
          ))}
          {adding ? (
            <div className="st-tr adding">
              <span className="st-grip off" />
              <span
                className="st-dot off"
                style={{ ["--c" as string]: TAG_COLORS[m.tags.length % TAG_COLORS.length] }}
              />
              <NameField
                initial=""
                placeholder={t("settings.tags.placeholder")}
                label={t("settings.tags.newName")}
                onCancel={() => setAdding(false)}
                onCommit={async (v) => {
                  if (!v.trim()) {
                    setAdding(false);
                    return null;
                  }
                  const r = await createTag(v);
                  if (!r.error) setAdding(false);
                  return r.error;
                }}
              />
            </div>
          ) : null}
          {!m.tags.length && !adding ? (
            <div className="st-empty">{t("settings.tags.empty")}</div>
          ) : null}
        </div>
        {doomed ? (
          <ConfirmDelete
            name={doomed.name}
            tasks={counts.get(doomed.name) ?? 0}
            onCancel={() => setDeleting(null)}
            onConfirm={() => {
              setDeleting(null);
              void deleteTag(doomed._id);
            }}
          />
        ) : null}
      </div>
      {picking && picked ? (
        <ColorPop
          anchor={picking.rect}
          current={picked.color}
          onClose={() => setPicking(null)}
          onPick={(c) => {
            setPicking(null);
            if (c !== picked.color) void recolorTag(picked._id, c);
          }}
        />
      ) : null}
    </>
  );
}

/**
 * The Files tab's tree: folders with single-child chains flattened, each
 * file with its change-kind glyph and size, the current file selected.
 * Ported from code-review's `file-explorer.tsx` (flattened folders, folders
 * open, follow the current file, generated files muted) without
 * `@pierre/trees`, whose bundle (about 250 KB with preact) would double the
 * page module for one column.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Icon } from "@bb-plugins/ui/icon";
import { collapsedReason } from "../../core/file-category.ts";
import type { ChangeFile } from "../../core/review.ts";
import { cx } from "../format.ts";
import { FileStatus } from "../file-cards.tsx";
import { Chevron } from "./icons.tsx";
import { scrollParent, useListWindow } from "./use-window.ts";

/** Every row is `h-7`, so a long tree windows without measuring. */
const ROW_HEIGHT = 28;

type Folder = { kind: "folder"; path: string; name: string; children: Node[] };
type Leaf = { kind: "file"; path: string; name: string; file: ChangeFile };
type Node = Folder | Leaf;

export function buildTree(files: readonly ChangeFile[]): Node[] {
  const root: Folder = { kind: "folder", path: "", name: "", children: [] };
  const folders = new Map<string, Folder>();
  for (const file of files) {
    const parts = file.path.split("/");
    let folder = root;
    for (const part of parts.slice(0, -1)) {
      const path = folder === root ? part : `${folder.path}/${part}`;
      let next = folders.get(path);
      if (!next) {
        next = { kind: "folder", path, name: part, children: [] };
        folders.set(path, next);
        folder.children.push(next);
      }
      folder = next;
    }
    folder.children.push({ kind: "file", path: file.path, name: parts.at(-1)!, file });
  }
  // `a/b/c/` with one child folder each reads as one row.
  const flatten = (node: Node): Node => {
    if (node.kind === "file") return node;
    let folder = node;
    while (folder.children.length === 1 && folder.children[0]!.kind === "folder") {
      const only = folder.children[0] as Folder;
      folder = { ...only, name: `${folder.name}/${only.name}` };
    }
    const children = folder.children.map(flatten).sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return { ...folder, children };
  };
  return (flatten(root) as Folder).children;
}

type Row = { node: Node; depth: number };

function visibleRows(nodes: readonly Node[], closed: ReadonlySet<string>, depth = 0): Row[] {
  return nodes.flatMap((node) => [
    { node, depth },
    ...(node.kind === "folder" && !closed.has(node.path)
      ? visibleRows(node.children, closed, depth + 1)
      : []),
  ]);
}

function treeRowKey(node: Node): string {
  return `${node.kind}:${node.path}`;
}

const TreeRow = memo(function TreeRow({
  node,
  depth,
  current,
  viewed,
  open,
  tabbable,
  onFile,
  onFolder,
  onFocusKey,
}: {
  node: Node;
  depth: number;
  current: boolean;
  viewed: boolean;
  open: boolean;
  tabbable: boolean;
  onFile: (path: string) => void;
  onFolder: (path: string) => void;
  onFocusKey: (key: string) => void;
}) {
  const rowKey = treeRowKey(node);
  const indent = { paddingInlineStart: 8 + Math.min(depth, 8) * 12 };
  if (node.kind === "folder")
    return (
      <button
        type="button"
        role="treeitem"
        tabIndex={tabbable ? 0 : -1}
        aria-level={depth + 1}
        aria-expanded={open}
        data-tree-key={rowKey}
        title={node.path}
        style={indent}
        onFocus={() => onFocusKey(rowKey)}
        onClick={() => onFolder(node.path)}
        className="flex h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent pe-2 text-start text-xs leading-4 text-muted-foreground hover:bg-surface-raised"
      >
        <Chevron
          className={cx(
            "shrink-0 transition-transform duration-150 motion-reduce:transition-none",
            !open && "-rotate-90",
          )}
        />
        <Icon aria-hidden name={open ? "FolderOpen" : "Folder"} className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate" title={node.name}>
          {node.name}
        </span>
      </button>
    );
  const { file } = node;
  const folded = collapsedReason(file);
  return (
    <button
      type="button"
      role="treeitem"
      tabIndex={tabbable ? 0 : -1}
      aria-level={depth + 1}
      aria-selected={current}
      data-tree-key={rowKey}
      title={folded ? `${folded}: ${file.path}` : file.path}
      style={indent}
      data-testid="sc-tree-file"
      onFocus={() => onFocusKey(rowKey)}
      onClick={() => onFile(file.path)}
      className={cx(
        "flex h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent pe-2 text-start text-[13px] leading-4 hover:bg-surface-raised aria-selected:bg-state-active aria-selected:font-medium",
        folded ? "text-muted-foreground" : "text-foreground",
        viewed && !current && "text-muted-foreground",
      )}
    >
      <FileStatus kind={file.kind} />
      <span className="min-w-0 flex-1 truncate" title={node.name}>
        {node.name}
      </span>
      {viewed ? (
        <Icon
          name="Check"
          className="size-3.5 shrink-0 text-success-foreground"
          aria-label="Viewed"
        />
      ) : null}
      {file.binary ? null : (
        <span className="shrink-0 font-mono text-[11px] text-(--tertiary-foreground) tabular-nums">
          <span className="text-success-foreground">+{file.additions}</span>{" "}
          <span className="text-destructive-text">−{file.deletions}</span>
        </span>
      )}
    </button>
  );
});

/** Top padding (`py-3`) of the tree container, for row offset arithmetic. */
const TREE_PAD_TOP = 12;

type TreeKeyAction = { kind: "focus"; index: number } | { kind: "toggle"; path: string } | null;

function parentRowIndex(rows: readonly Row[], index: number, depth: number): number {
  for (let prev = index - 1; prev >= 0; prev--) {
    if (rows[prev]!.depth === depth - 1) return prev;
  }
  return -1;
}

function arrowRightAction(
  rows: readonly Row[],
  index: number,
  closed: ReadonlySet<string>,
): TreeKeyAction {
  const row = rows[index]!;
  if (row.node.kind !== "folder") return null;
  if (closed.has(row.node.path)) return { kind: "toggle", path: row.node.path };
  const next = rows[index + 1];
  return next && next.depth > row.depth ? { kind: "focus", index: index + 1 } : null;
}

function arrowLeftAction(
  rows: readonly Row[],
  index: number,
  closed: ReadonlySet<string>,
): TreeKeyAction {
  const row = rows[index]!;
  if (row.node.kind === "folder" && !closed.has(row.node.path)) {
    return { kind: "toggle", path: row.node.path };
  }
  if (row.depth === 0) return null;
  const parent = parentRowIndex(rows, index, row.depth);
  return parent >= 0 ? { kind: "focus", index: parent } : null;
}

/** WAI-ARIA tree keyboard mapping for ArrowUp/Down/Left/Right/Home/End. */
function treeKeyAction(
  key: string,
  rows: readonly Row[],
  index: number,
  closed: ReadonlySet<string>,
): TreeKeyAction {
  switch (key) {
    case "ArrowDown":
      return index + 1 < rows.length ? { kind: "focus", index: index + 1 } : null;
    case "ArrowUp":
      return index > 0 ? { kind: "focus", index: index - 1 } : null;
    case "Home":
      return { kind: "focus", index: 0 };
    case "End":
      return { kind: "focus", index: rows.length - 1 };
    case "ArrowRight":
      return arrowRightAction(rows, index, closed);
    case "ArrowLeft":
      return arrowLeftAction(rows, index, closed);
    default:
      return null;
  }
}

function findRowButton(list: HTMLElement | null, key: string): HTMLButtonElement | undefined {
  if (!list) return undefined;
  return [...list.querySelectorAll<HTMLButtonElement>("[data-tree-key]")].find(
    (button) => button.getAttribute("data-tree-key") === key,
  );
}

function resolveActiveKey(
  rows: readonly Row[],
  focusedKey: string | null,
  current: string | null,
): string | null {
  const keys = new Set(rows.map((entry) => treeRowKey(entry.node)));
  if (focusedKey && keys.has(focusedKey)) return focusedKey;
  if (current && keys.has(`file:${current}`)) return `file:${current}`;
  return rows[0] ? treeRowKey(rows[0].node) : null;
}

function scrollTreeIndex(list: HTMLElement | null, margin: number, index: number): void {
  if (!list || index < 0) return;
  const scroller = scrollParent(list);
  if (!scroller || scroller.clientHeight <= 0) return;
  const itemTop = margin + TREE_PAD_TOP + index * ROW_HEIGHT;
  const itemBottom = itemTop + ROW_HEIGHT;
  if (itemTop < scroller.scrollTop) {
    scroller.scrollTo({ top: Math.max(0, itemTop - ROW_HEIGHT) });
  } else if (itemBottom > scroller.scrollTop + scroller.clientHeight) {
    scroller.scrollTo({ top: Math.max(0, itemBottom - scroller.clientHeight + ROW_HEIGHT) });
  }
}

function useFolders(current: string | null) {
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = useCallback(
    (path: string) =>
      setClosed((previous) => {
        const next = new Set(previous);
        if (!next.delete(path)) next.add(path);
        return next;
      }),
    [],
  );
  // Open ancestors once on navigation. A reader may still collapse the active folder.
  const [followed, setFollowed] = useState(current);
  if (current !== followed) {
    setFollowed(current);
    if (current && closed.size) {
      const next = new Set([...closed].filter((path) => !current.startsWith(`${path}/`)));
      if (next.size !== closed.size) setClosed(next);
    }
  }
  return { closed, toggle };
}

export function FileTree({
  files,
  viewed,
  current,
  onSelect,
}: {
  files: readonly ChangeFile[];
  viewed?: ReadonlySet<string>;
  current: string | null;
  onSelect: (path: string) => void;
}) {
  const tree = useMemo(() => buildTree(files), [files]);
  const { closed, toggle } = useFolders(current);
  const rows = useMemo(() => visibleRows(tree, closed), [tree, closed]);
  const [list, setList] = useState<HTMLDivElement | null>(null);
  const sizeOf = useCallback(() => ROW_HEIGHT, []);
  const keyOf = useCallback((index: number) => treeRowKey(rows[index]!.node), [rows]);
  // A 300-file tree is thousands of nodes; past 50 rows only those near the view mount.
  const win = useListWindow({ count: rows.length, sizeOf, keyOf, list });

  // WAI-ARIA roving tabIndex: defaults to the current file (or first row) and tracks arrow navigation.
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const activeKey = useMemo(
    () => resolveActiveKey(rows, focusedKey, current),
    [rows, focusedKey, current],
  );

  // Auto-scroll the current file into view inside the tree's own scroller as reading follows scroll.
  const lastScrolledCurrent = useRef<string | null>(null);
  useEffect(() => {
    if (!list || !current || current === lastScrolledCurrent.current) return;
    const index = rows.findIndex(
      (entry) => entry.node.kind === "file" && entry.node.path === current,
    );
    if (index < 0) return;
    lastScrolledCurrent.current = current;
    scrollTreeIndex(list, win.margin, index);
  }, [current, rows, list, win.margin]);

  const focusRow = useCallback(
    (index: number) => {
      const target = rows[index];
      if (!target) return;
      const key = treeRowKey(target.node);
      setFocusedKey(key);
      scrollTreeIndex(list, win.margin, index);
      const immediate = findRowButton(list, key);
      if (immediate) immediate.focus({ preventScroll: true });
      else requestAnimationFrame(() => findRowButton(list, key)?.focus({ preventScroll: true }));
    },
    [rows, list, win.margin],
  );

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (rows.length === 0) return;
      const targetKey =
        (event.target instanceof Element
          ? event.target.closest("[data-tree-key]")?.getAttribute("data-tree-key")
          : null) ?? activeKey;
      const index = rows.findIndex((entry) => treeRowKey(entry.node) === targetKey);
      if (index < 0) return;
      const action = treeKeyAction(event.key, rows, index, closed);
      if (!action) return;
      event.preventDefault();
      if (action.kind === "focus") focusRow(action.index);
      else toggle(action.path);
    },
    [rows, activeKey, closed, toggle, focusRow],
  );

  const row = ({ node, depth }: Row) => {
    const key = treeRowKey(node);
    return (
      <TreeRow
        key={key}
        node={node}
        depth={depth}
        current={node.kind === "file" && node.path === current}
        viewed={node.kind === "file" && Boolean(viewed?.has(node.path))}
        open={node.kind === "folder" && !closed.has(node.path)}
        tabbable={key === activeKey}
        onFile={onSelect}
        onFolder={toggle}
        onFocusKey={setFocusedKey}
      />
    );
  };
  return (
    <div
      ref={setList}
      role="tree"
      tabIndex={-1}
      aria-label="Changed files"
      onKeyDown={onKeyDown}
      className="flex flex-col px-2 py-3"
    >
      {win.items ? (
        <div className="relative" style={{ height: win.total }}>
          {win.items.map((virtual) => (
            <div
              key={virtual.key as string}
              className="absolute inset-x-0 top-0"
              style={{ transform: `translateY(${virtual.start - win.margin}px)` }}
            >
              {row(rows[virtual.index]!)}
            </div>
          ))}
        </div>
      ) : (
        rows.map(row)
      )}
    </div>
  );
}

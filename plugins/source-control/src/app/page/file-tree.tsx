/**
 * The Files tab's tree: folders with single-child chains flattened, each
 * file with its change-kind glyph and size, the current file selected. Its
 * rows, folds and arrow keys are the sidebar list's (`@bb-plugins/ui`). It
 * adds what 2,000 files need: a window, one tab stop, Home and End past the
 * window, and lower rows.
 *
 * Ported from code-review's `file-explorer.tsx` (flattened folders, folders
 * open, follow the current file, generated files muted) without
 * `@pierre/trees`, whose bundle (about 250 KB with preact) would double the
 * page module for one column.
 */
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { Icon } from "@bb-plugins/ui/icon";
import {
  SidebarBranch,
  SidebarItem,
  SidebarList,
  SidebarLoading,
  SidebarRows,
} from "@bb-plugins/ui/sidebar-list";
import { sidebarSizes } from "@bb-plugins/ui/sidebar-sizes";
import { collapsedReason } from "../../core/file-category.ts";
import type { ChangeFile } from "../../core/review.ts";
import { plural } from "../format.ts";
import { FileStatus } from "../file-cards.tsx";
import { scrollParent, useListWindow } from "./use-window.ts";

/**
 * The tree's column beside the diff, on the page's own ground. Names take the page's ink, not the
 * sidebar's quieter one, so that a dim name still says "viewed" or "generated".
 */
const TREE_PANE =
  "w-68 flex-none border-e border-solid border-border-hairline bg-transparent text-foreground";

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

/** `end` is the row after the last one drawn under it. */
type Row = { key: string; node: Node; depth: number; end: number };

function visibleRows(
  nodes: readonly Node[],
  closed: ReadonlySet<string>,
  depth = 0,
  rows: Row[] = [],
): Row[] {
  for (const node of nodes) {
    const row = { key: `${node.kind}:${node.path}`, node, depth, end: 0 };
    rows.push(row);
    if (node.kind === "folder" && !closed.has(node.path))
      visibleRows(node.children, closed, depth + 1, rows);
    row.end = rows.length;
  }
  return rows;
}

/**
 * The rows to draw between `from` and `to` at one depth, each with how many rows are left out
 * before it. The last entry holds those after them.
 */
function drawnRows(
  rows: readonly Row[],
  from: number,
  to: number,
  isDrawn: (index: number, end: number) => boolean,
): { row: Row | null; index: number; skipped: number }[] {
  const drawn: { row: Row | null; index: number; skipped: number }[] = [];
  let next = from;
  for (let index = from; index < to; index = rows[index]!.end) {
    const row = rows[index]!;
    if (!isDrawn(index, row.end)) continue;
    drawn.push({ row, index, skipped: index - next });
    next = row.end;
  }
  return [...drawn, { row: null, index: to, skipped: to - next }];
}

/** Where a `treeitem` stands in the tree. Only the `tabbable` one is a tab stop. */
const place = (key: string, depth: number, tabbable: boolean, onFocusKey: (key: string) => void) =>
  ({
    "aria-level": depth + 1,
    tabIndex: tabbable ? 0 : -1,
    "data-tree-key": key,
    onFocus: () => onFocusKey(key),
  }) as const;

const FileRow = memo(function FileRow({
  file,
  name,
  depth,
  current,
  viewed,
  tabbable,
  onFile,
  onFocusKey,
}: {
  file: ChangeFile;
  name: string;
  depth: number;
  current: boolean;
  viewed: boolean;
  tabbable: boolean;
  onFile: (path: string) => void;
  onFocusKey: (key: string) => void;
}) {
  const folded = collapsedReason(file);
  const facts = [
    name,
    file.kind,
    viewed ? "viewed" : null,
    file.binary ? null : `+${file.additions} −${file.deletions}`,
  ];
  return (
    <SidebarItem
      label={name}
      title={folded ? `${folded}: ${file.path}` : file.path}
      icon={<FileStatus kind={file.kind} />}
      selected={current}
      quiet={!current && (viewed || folded !== null)}
      target={
        // oxlint-disable-next-line jsx-a11y/control-has-associated-label -- it is named below.
        <button
          type="button"
          role="treeitem"
          {...place(`file:${file.path}`, depth, tabbable, onFocusKey)}
          aria-label={facts.filter(Boolean).join(", ")}
          aria-selected={current}
          aria-current={current || undefined}
          data-testid="sc-tree-file"
          onClick={() => onFile(file.path)}
        />
      }
      end={
        <span aria-hidden className="flex items-center gap-1.5">
          {viewed ? <Icon name="Check" className="size-3.5 text-success-foreground" /> : null}
          {file.binary ? null : (
            <span className="font-mono text-[11px] text-(--tertiary-foreground) tabular-nums">
              <span className="text-success-foreground">+{file.additions}</span>{" "}
              <span className="text-destructive-text">−{file.deletions}</span>
            </span>
          )}
        </span>
      }
    />
  );
});

/** Scrolls the list's own scroller, and only it, until a row and the one beside it show. */
function scrollToRow(list: HTMLElement, top: number, height: number): void {
  const scroller = scrollParent(list);
  if (!scroller || scroller.clientHeight <= 0) return;
  if (top < scroller.scrollTop) scroller.scrollTo({ top: Math.max(0, top - height) });
  else if (top + height > scroller.scrollTop + scroller.clientHeight)
    scroller.scrollTo({ top: top + 2 * height - scroller.clientHeight });
}

/** Whether any of a row is in its scroller's view. */
function isInView(row: HTMLElement): boolean {
  const view = scrollParent(row)?.getBoundingClientRect();
  const box = row.getBoundingClientRect();
  return !view || (box.bottom > view.top && box.top < view.bottom);
}

/** Runs once no folder is sliding, and returns how to call that off. jsdom has no animations. */
function afterSlides(list: HTMLElement, run: () => void): () => void {
  let off = false;
  const slides = list.getAnimations?.({ subtree: true }) ?? [];
  if (slides.length === 0) run();
  else
    void Promise.allSettled(slides.map(({ finished }) => finished)).then(() => {
      if (!off) run();
      return undefined;
    });
  return () => {
    off = true;
  };
}

/** `slide` is whether the last fold was a click on a folder in view: only that one slides. */
function useFolders(current: string | null) {
  const [{ closed, slide }, setFolders] = useState<{
    closed: ReadonlySet<string>;
    slide: boolean;
  }>(() => ({ closed: new Set(), slide: false }));
  const toggle = useCallback(
    (path: string, slide: boolean) =>
      setFolders((previous) => {
        const next = new Set(previous.closed);
        if (!next.delete(path)) next.add(path);
        return { closed: next, slide };
      }),
    [],
  );
  // Open ancestors once on navigation. A reader may still collapse the active folder.
  const [followed, setFollowed] = useState(current);
  if (current !== followed) {
    setFollowed(current);
    if (current && closed.size) {
      const next = new Set([...closed].filter((path) => !current.startsWith(`${path}/`)));
      if (next.size !== closed.size) setFolders({ closed: next, slide: false });
    }
  }
  return { closed, slide, toggle };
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
  const { closed, slide, toggle } = useFolders(current);
  const rows = useMemo(() => visibleRows(tree, closed), [tree, closed]);
  const [list, setList] = useState<HTMLDivElement | null>(null);
  const { row: height } = sidebarSizes(useIsCompactViewport(), usePointerCoarse(), true);
  const sizeOf = useCallback(() => height, [height]);
  const keyOf = useCallback((index: number) => rows[index]!.key, [rows]);
  // A 300-file tree is thousands of nodes; past 50 rows only those near the view mount.
  const { items, margin } = useListWindow({ count: rows.length, sizeOf, keyOf, list });

  // The tree's one tab stop: the row last focused, else the current file, else the first row.
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const active = useMemo(() => {
    const find = (key: string | null) => rows.findIndex((row) => row.key === key);
    const focused = find(focusedKey);
    return focused >= 0 ? focused : Math.max(0, find(`file:${current}`));
  }, [rows, focusedKey, current]);

  // The tree follows the file being read.
  const followed = useRef<string | null>(null);
  useEffect(() => {
    if (!list || !current || current === followed.current) return;
    const index = rows.findIndex((row) => row.key === `file:${current}`);
    if (index < 0) return;
    // A folder still sliding open has no room to scroll to yet.
    return afterSlides(list, () => {
      followed.current = current;
      scrollToRow(list, margin + index * height, height);
    });
  }, [current, rows, list, margin, height]);

  // The list's own keys go from row to row. Home and End can lead to one that isn't drawn yet.
  const awaited = useRef<string | null>(null);
  const focusActive = () => list?.querySelector<HTMLElement>('[tabindex="0"]')?.focus();
  useEffect(() => {
    // An earlier draw's effect can still be on its way when the key is pressed.
    if (awaited.current === null || awaited.current !== rows[active]?.key) return;
    awaited.current = null;
    focusActive();
  });
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "Home" && event.key !== "End") return;
    const index = event.key === "Home" ? 0 : rows.length - 1;
    const row = rows[index];
    if (!row) return;
    event.preventDefault();
    if (index === active) return focusActive();
    awaited.current = row.key;
    setFocusedKey(row.key);
  };

  const first = items ? items[0]!.index : 0;
  const last = items ? items.at(-1)!.index : rows.length - 1;

  // An opening folder pushes the rows below it out of the view. The window has left them behind at
  // once, so they stay drawn until it stops: the row it is, and the last one drawn when it opened.
  const [opening, setOpening] = useState<{ index: number; last: number } | null>(null);
  useEffect(() => {
    if (opening && list) return afterSlides(list, () => setOpening(null));
    return undefined;
  }, [opening, list]);
  const pushedFrom = opening ? (rows[opening.index]?.end ?? rows.length) : 0;
  const pushedTo = opening ? pushedFrom + opening.last - opening.index : 0;

  /** Near the view, or the tab stop and its neighbours, which keys go to from anywhere. */
  const isDrawn = (from: number, end: number) =>
    (from <= last && end > first) ||
    (from <= active + 1 && end >= active) ||
    (from < pushedTo && end > pushedFrom);

  const draw = (from: number, to: number): ReactNode =>
    drawnRows(rows, from, to, isDrawn).map(({ row, index, skipped }) => (
      <Fragment key={row?.key ?? "end"}>
        {/* Rows that aren't drawn leave their height behind. */}
        {skipped > 0 && <li role="none" style={{ height: skipped * height }} />}
        {row && drawRow(row, index)}
      </Fragment>
    ));
  const drawRow = ({ key, node, depth, end }: Row, index: number) =>
    node.kind === "file" ? (
      <FileRow
        file={node.file}
        name={node.name}
        depth={depth}
        current={node.path === current}
        viewed={Boolean(viewed?.has(node.path))}
        tabbable={index === active}
        onFile={onSelect}
        onFocusKey={setFocusedKey}
      />
    ) : (
      <SidebarBranch
        label={node.name}
        title={node.path}
        quiet
        open={!closed.has(node.path)}
        animate={slide}
        target={
          // oxlint-disable-next-line jsx-a11y/control-has-associated-label -- the row names it.
          <button
            type="button"
            role="treeitem"
            {...place(key, depth, index === active, setFocusedKey)}
            onClick={({ currentTarget }) => {
              const slides = isInView(currentTarget);
              toggle(node.path, slides);
              setOpening(slides && closed.has(node.path) ? { index, last } : null);
            }}
          />
        }
      >
        {() => draw(index + 1, end)}
      </SidebarBranch>
    );
  return (
    <SidebarList dense aria-label={plural(files.length, "file")} className={TREE_PANE}>
      <div
        ref={setList}
        role="tree"
        tabIndex={-1}
        aria-label="Changed files"
        onKeyDown={onKeyDown}
        // The window follows where the scroll is; the browser must not move it for rows left out.
        className="my-2 [overflow-anchor:none]"
      >
        <SidebarRows tree level={0}>
          {draw(0, rows.length)}
        </SidebarRows>
      </div>
    </SidebarList>
  );
}

/** Holds the tree's place while its files load. */
export const FileTreeLoading = ({ loading }: { loading: boolean }) => (
  <SidebarList dense aria-label="Files" className={TREE_PANE}>
    {loading ? (
      <SidebarRows level={0}>
        <SidebarLoading rows={8} label="Loading files…" />
      </SidebarRows>
    ) : null}
  </SidebarList>
);

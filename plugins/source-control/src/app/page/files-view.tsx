/**
 * A Change's files at one revision, as the Files tab (and a commit in the
 * Commits tab) shows them: the tree beside a column of file cards whose
 * diffs Pierre virtualizes against the column, as gitbutler's scroll area
 * does. A card asks for its patch only when open and near the viewport;
 * lockfiles and generated files start collapsed.
 */
import {
  experimental_useCodeTheme as useCodeTheme,
  experimental_useRpcQuery as useRpcQuery,
} from "@get-bb/plugin-sdk/app";
import { Virtualizer } from "@pierre/diffs";
import { FileDiff, VirtualizerContext } from "@pierre/diffs/react";
import {
  createContext,
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { toast } from "sonner";
// workaround:source-control/shadow-code-sidebar-swipe begin
import { guardCodeSwipe, recheckCodeSwipe } from "../code-swipe.ts";
// workaround:source-control/shadow-code-sidebar-swipe end
import { describeProblem, type FilePatch } from "../../core/change.ts";
import { collapsedReason, groupByCategory } from "../../core/file-category.ts";
import { readingOrder, viewedAtHead, viewedBlob } from "../../core/guide.ts";
import type { ChangeKey } from "../../core/ids.ts";
import { startsCollapsed, type ChangeFile, type ReviewRevision } from "../../core/review.ts";
import { sourceControlContract } from "../../contract/rpc.ts";
import {
  FileName,
  FileRowsSkeleton,
  FileStatus,
  PatchesProblem,
  parsePatch,
} from "../file-cards.tsx";
import { cx, plural } from "../format.ts";
import { CopyValue } from "../copy-value.tsx";
import { Badge } from "@bb-plugins/ui/badge";
import { useGuide, useViewedActions, type GuideRead } from "../guide-data.ts";
import {
  newDraftId,
  useChangeReview,
  useReviewActions,
  type ReviewActions,
} from "../review-data.ts";
import {
  FileReviewInterner,
  annotationSide,
  entryAnchor,
  lineKey,
  patchLinesOf,
  sameArray,
  type FileReview,
  type PatchLines,
} from "../review-model.ts";
import { Checkbox, ViewerContext } from "../review-ui.tsx";
import {
  AddCommentButton,
  LineThread,
  type AnnotationContext,
  type ComposerEntry,
  type LineEntry,
} from "./annotations.tsx";
import {
  closeComposer as closeStoredComposer,
  hasOpenComposer,
  newComposerKey,
  openNewComposer,
  useHasOpenComposer,
  useOpenNewComposers,
  type DiffLineSide,
} from "./composer-drafts.ts";
import { FileWorkspace, type FileNavigation } from "./file-navigation.tsx";
import { FilteredOut, CategoryGroupHeader, useCategoryFilterState } from "./category-bar.tsx";
import { FileTree } from "./file-tree.tsx";
import { LinePicker } from "./line-picker.tsx";
import { Chevron } from "./icons.tsx";
import {
  LARGE_FILE_LINES,
  revisionId,
  usePatch,
  usePatchStore,
  type PatchEntry,
  type PatchStore,
} from "./patches.ts";
import { answerOf, DIFF_WRAP, RevealRequestContext, useWidth } from "./hooks.ts";
import { commentsState, type PullRequestRead } from "./pull-request-read.ts";
import { ReviewScroller } from "./review-bar.tsx";
import { FocusContext, type Spot } from "./review-focus.ts";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { EmptyState } from "@bb-plugins/ui/empty-state";

// ── The file being read ────────────────────────────────────────────────

/** The column's current file, outside React state: scrolling redraws only what subscribes. */
export class Reading {
  private path: string | null;
  private readonly listeners = new Set<() => void>();

  constructor(path: string | null) {
    this.path = path;
  }

  get = (): string | null => this.path;

  set = (path: string | null): void => {
    if (path === this.path) return;
    this.path = path;
    for (const listener of this.listeners) listener();
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
}

// ── Near the viewport ──────────────────────────────────────────────────

/** Told when the card comes within AHEAD of the viewport, and when it leaves again. */
type Watch = (path: string, element: Element | null, onNear: (near: boolean) => void) => void;

export type Column = {
  watch: Watch;
  /** The cards by path, for scrolling to one. */
  cards: Map<string, Element>;
  /** Each card's last drawn height keyed by `(path, open)`, so a far card keeps its place. */
  heights: Map<string, number>;
  /**
   * Holds a picked card or section header at the top of `box` while the cards
   * around it draw, until the reader scrolls themselves, a quiet window
   * elapses, or the next pick. After a jump the cards near the view draw and
   * change height; the browser's scroll anchoring then follows some node below
   * the pick (it ignores a card whose own height changes), carrying the column
   * thousands of pixels past the picked file.
   */
  pin: (target: string | Element, box: HTMLElement) => void;
  /** After scrolling a pinned column on the reader's behalf: hold the card where it now sits. */
  repin: () => void;
  /** Lets the column go, before scrolling it somewhere other than the pinned card. */
  unpin: () => void;
};

/** What the reader does to scroll the column themselves, which ends a pin. */
const OWN_SCROLL = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

/** How long after a pin a scroll it did not write is taken for the jump settling. */
const SETTLE_MS = 600;
/** Quiet window after the last resize/repin before releasing `overflow-anchor: none` automatically. */
const QUIET_RELEASE_MS = 1500;

function heightKey(path: string, open: boolean): string {
  return `${open ? "1" : "0"}:${path}`;
}

export const ColumnContext = createContext<Column | null>(null);

/** Whether diffs wrap long lines: when the diff column is narrower than `DIFF_WRAP`. */
export const WrapContext = createContext(false);
const SplitContext = createContext(false);
/** What a card says of a diff too large to draw, where the surface offers its own way to read it. */
export const TooLargeContext = createContext<string | null>(null);

/** Cards drawn before the observer reports: about a screen of them. */
export const EAGER_CARDS = 8;

/** How far ahead of the viewport a card asks for its patch, harmonized with Pierre's 4000px window. */
const AHEAD = "3600px 0px";

export function useColumn(
  scroller: RefObject<HTMLElement | null>,
  onCurrent: (path: string) => void,
  revisionKey?: string,
): Column {
  const current = useRef(onCurrent);
  useLayoutEffect(() => {
    current.current = onCurrent;
  });
  const [column] = useState(() => {
    const cards = new Map<string, Element>();
    const near = new Map<Element, (near: boolean) => void>();
    const heights = new Map<string, number>();
    let pinned: {
      card: Element;
      box: HTMLElement;
      at: number;
      /** Until when a scroll the pin did not write is the jump settling, not the reader. */
      settling: number;
      /** The scroll the pin last left the column at. */
      wrote: number;
      /** Auto-release timer so `overflow-anchor: none` never sticks permanently. */
      quietTimer: ReturnType<typeof setTimeout> | null;
    } | null = null;
    const offsetOf = (card: Element, box: HTMLElement) =>
      card.getBoundingClientRect().top - box.getBoundingClientRect().top;
    const scheduleRelease = () => {
      if (!pinned) return;
      if (pinned.quietTimer !== null) clearTimeout(pinned.quietTimer);
      pinned.quietTimer = setTimeout(unpin, QUIET_RELEASE_MS);
    };
    const hold = () => {
      if (!pinned) return;
      const drift = offsetOf(pinned.card, pinned.box) - pinned.at;
      if (Math.abs(drift) >= 1) {
        pinned.box.scrollTop += drift;
        scheduleRelease();
      }
      pinned.wrote = pinned.box.scrollTop;
    };
    // Just after a jump, a re-render can briefly shorten the column and clamp its scroll with
    // no size changing for good, so no resize reports it: the scroll does. Later, a scroll the
    // pin did not write is the reader's (a scrollbar drag, Tab into the column, find in page).
    const onScroll = () => {
      if (!pinned) return;
      if (performance.now() < pinned.settling) hold();
      else if (Math.abs(pinned.box.scrollTop - pinned.wrote) >= 1) unpin();
    };
    const unpin = () => {
      if (!pinned) return;
      if (pinned.quietTimer !== null) clearTimeout(pinned.quietTimer);
      pinned.box.style.removeProperty("overflow-anchor");
      for (const type of OWN_SCROLL) pinned.box.removeEventListener(type, unpin);
      pinned.box.removeEventListener("scroll", onScroll);
      pinned = null;
    };
    const pin = (target: string | Element, box: HTMLElement) => {
      unpin();
      const card = typeof target === "string" ? cards.get(target) : target;
      if (!card) return;
      // At the column's top, even when the column ends too soon to put it there yet.
      pinned = {
        card,
        box,
        at: 0,
        settling: performance.now() + SETTLE_MS,
        wrote: box.scrollTop,
        quietTimer: null,
      };
      // The pin does the anchoring; the browser's would fight it.
      box.style.setProperty("overflow-anchor", "none");
      for (const type of OWN_SCROLL) box.addEventListener(type, unpin, { passive: true });
      box.addEventListener("scroll", onScroll, { passive: true });
      scheduleRelease();
    };
    const paths = new Map<Element, string>();
    let sized: ResizeObserver | null = null;
    let ahead: IntersectionObserver | null = null;
    let top: IntersectionObserver | null = null;
    const inBand = new Set<Element>();
    const setup = (root: HTMLElement) => {
      // Heights come from ResizeObserver entries, after layout: nothing is measured on demand.
      // A pin reads its card's place here too, after layout and before paint, so it never flickers.
      if (typeof ResizeObserver !== "undefined") {
        sized = new ResizeObserver((entries) => {
          for (const entry of entries) {
            const path = paths.get(entry.target);
            const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
            if (path && height > 0) {
              const open = entry.target.getAttribute("data-open") === "true";
              heights.set(heightKey(path, open), height);
            }
          }
          hold();
        });
      }
      if (typeof IntersectionObserver !== "undefined") {
        ahead = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) near.get(entry.target)?.(entry.isIntersecting);
          },
          { root, rootMargin: AHEAD },
        );
        // The first card in the top band is the one being read. A jump or a card resizing can
        // pass several through it in one batch, so the band is tracked whole and read in page order.
        top = new IntersectionObserver(
          (entries) => {
            for (const entry of entries)
              if (entry.isIntersecting) inBand.add(entry.target);
              else inBand.delete(entry.target);
            // A pick near the end cannot reach the top band; it stays the current file while held.
            if (pinned) return;
            let first: Element | null = null;
            for (const element of inBand)
              if (
                !first ||
                element.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING
              )
                first = element;
            const path = first ? paths.get(first) : undefined;
            if (path) current.current(path);
          },
          { root, rootMargin: "-8px 0px -70% 0px" },
        );
      }
      // Re-observe every currently mounted card (covers initial mount and StrictMode remounts).
      for (const element of cards.values()) {
        sized?.observe(element);
        ahead?.observe(element);
        top?.observe(element);
      }
    };
    const watch: Watch = (path, element, onNear) => {
      if (!element) return;
      cards.set(path, element);
      paths.set(element, path);
      near.set(element, onNear);
      sized?.observe(element);
      if (typeof IntersectionObserver === "undefined") {
        // No observer (tests, very old engines): every open card is near.
        onNear(true);
        return;
      }
      ahead?.observe(element);
      top?.observe(element);
    };
    return {
      column: { watch, cards, heights },
      setup,
      pin,
      unpin,
      repin() {
        if (!pinned) return;
        pinned.at = offsetOf(pinned.card, pinned.box);
        pinned.settling = performance.now() + SETTLE_MS;
        pinned.wrote = pinned.box.scrollTop;
        scheduleRelease();
      },
      clearHeights() {
        heights.clear();
      },
      teardown() {
        unpin();
        sized?.disconnect();
        ahead?.disconnect();
        top?.disconnect();
        inBand.clear();
        sized = ahead = top = null;
      },
      forget(element: Element) {
        if (pinned?.card === element) unpin();
        near.delete(element);
        paths.delete(element);
        sized?.unobserve(element);
        inBand.delete(element);
        ahead?.unobserve(element);
        top?.unobserve(element);
      },
    };
  });
  useEffect(() => {
    const element = scroller.current;
    if (element) column.setup(element);
    return () => column.teardown();
  }, [column, scroller]);
  const prevRevision = useRef(revisionKey);
  useEffect(() => {
    if (prevRevision.current === revisionKey) return;
    prevRevision.current = revisionKey;
    column.clearHeights();
  }, [column, revisionKey]);
  return useMemo(
    () => ({
      cards: column.column.cards,
      heights: column.column.heights,
      pin: column.pin,
      repin: column.repin,
      unpin: column.unpin,
      watch: (path, element, onNear) => {
        if (element) column.column.watch(path, element, onNear);
        else {
          const old = column.column.cards.get(path);
          if (old) {
            column.forget(old);
            column.column.cards.delete(path);
          }
        }
      },
    }),
    [column],
  );
}

// ── A file card ────────────────────────────────────────────────────────

/** Space a diff will take, reserved while its patch loads so the column does not jump. */
function reservedHeight(file: ChangeFile): number {
  const lines = Math.min(file.additions + file.deletions, 30);
  return Math.max(2, lines) * 20 + 16;
}

/** A card never drawn: its header, and the space its diff will reserve. */
function farHeight(file: ChangeFile, open: boolean): number {
  return 40 + 2 + (open ? reservedHeight(file) : 0);
}

// ── Annotations ────────────────────────────────────────────────────────

type DiffAnnotation = { side: "additions" | "deletions"; lineNumber: number; metadata: string };

type Lines = {
  /** Each shown line's entries, by `lineKey`. */
  byLine: ReadonlyMap<string, readonly LineEntry[]>;
  /** Entries whose line the diff does not show: on another head, on the whole file, or no diff to show. */
  loose: readonly LineEntry[];
  annotations: readonly DiffAnnotation[];
};

const NO_ENTRIES: readonly LineEntry[] = Object.freeze([]);
const NO_ANNOTATIONS: readonly DiffAnnotation[] = Object.freeze([]);

/**
 * A file's entries by the line they sit under. A line whose entries are the
 * same objects keeps its array, and the annotation list keeps its identity
 * while the same lines carry entries, so Pierre redraws the diff only when a
 * line gains or loses its annotation.
 */
class LineInterner {
  private last: Lines = { byLine: new Map(), loose: NO_ENTRIES, annotations: NO_ANNOTATIONS };
  private lastKeys = "";

  build(entries: readonly LineEntry[], shown: PatchLines | null, head: string): Lines {
    const byLine = new Map<string, LineEntry[]>();
    const loose: LineEntry[] = [];
    for (const entry of entries) {
      const anchor = entry.kind === "composer" ? entry.anchor : entryAnchor(entry);
      // Lines numbered at another head are not this diff's lines.
      const key =
        anchor.line === null || anchor.head !== head
          ? null
          : lineKey(annotationSide(anchor), anchor.line);
      if (!shown || key === null || !shown.rows.has(key)) loose.push(entry);
      else byLine.set(key, [...(byLine.get(key) ?? []), entry]);
    }
    const kept = new Map<string, readonly LineEntry[]>();
    for (const [key, list] of byLine) kept.set(key, sameArray(this.last.byLine.get(key), list));
    const keys = [...kept.keys()].toSorted(
      (a, b) => (shown?.rows.get(a) ?? 0) - (shown?.rows.get(b) ?? 0) || a.localeCompare(b),
    );
    const joined = keys.join("|");
    const annotations =
      joined === this.lastKeys
        ? this.last.annotations
        : keys.map((key) => {
            const [side, line] = key.split(":") as ["additions" | "deletions", string];
            return { side, lineNumber: Number(line), metadata: key };
          });
    this.lastKeys = joined;
    this.last = { byLine: kept, loose: sameArray(this.last.loose, loose), annotations };
    return this.last;
  }
}

type LocalComposer = {
  key: string;
  side: DiffLineSide;
  line: number;
  draftId: string;
};
type Hovered = () => { lineNumber: number; side: DiffLineSide } | undefined;

/**
 * A file's annotations: its entries by line, any open line composers (persisted
 * per Change so scrolling, tab switches, and simultaneous composers never lose
 * drafts), and Pierre's render callbacks. Null `actions` draws none.
 */
function useLineAnnotations({
  changeKey,
  path,
  review,
  actions,
  head,
  shown,
}: {
  changeKey: ChangeKey | null;
  path: string;
  review: FileReview | undefined;
  actions: ReviewActions | null;
  head: string;
  shown: PatchLines | null;
}) {
  const storedComposers = useOpenNewComposers(changeKey, path);
  const [localComposers, setLocalComposers] = useState<readonly LocalComposer[]>([]);
  const openList = changeKey ? storedComposers : localComposers;
  const closeComposer = useCallback(
    (composerKey: string, keepDraft = false) => {
      if (changeKey) {
        closeStoredComposer(changeKey, composerKey, { keepDraft });
      } else {
        setLocalComposers((prev) => prev.filter((item) => item.key !== composerKey));
      }
    },
    [changeKey],
  );
  const context = useMemo<AnnotationContext | null>(
    () => (actions ? { changeKey, actions, closeComposer } : null),
    [changeKey, actions, closeComposer],
  );
  const composers = useMemo<readonly ComposerEntry[]>(
    () =>
      openList.map((item) => ({
        kind: "composer" as const,
        id: "composer:" + lineKey(item.side, item.line),
        composerKey: item.key,
        draftId: item.draftId,
        anchor: {
          path,
          line: item.line,
          startLine: null,
          side: item.side === "deletions" ? "LEFT" : "RIGHT",
          head,
        },
      })),
    [openList, path, head],
  );
  const [interner] = useState(() => new LineInterner());
  const lines = useMemo(() => {
    const entries: LineEntry[] = [...(review?.entries ?? NO_ENTRIES), ...composers];
    return interner.build(entries, shown, head);
  }, [interner, review, composers, shown, head]);
  const { byLine } = lines;
  const renderAnnotation = useCallback(
    (annotation: DiffAnnotation) => {
      const entries = byLine.get(annotation.metadata);
      if (!entries || !context) return null;
      return (
        <LineThread
          key={annotation.metadata}
          lineKey={annotation.metadata}
          entries={entries}
          inset
          context={context}
        />
      );
    },
    [byLine, context],
  );
  const openComposer = useCallback(
    (side: DiffLineSide, lineNumber: number) => {
      if (changeKey) {
        openNewComposer(changeKey, path, side, lineNumber);
        return;
      }
      const key = newComposerKey(path, side, lineNumber);
      setLocalComposers((prev) =>
        prev.some((item) => item.key === key)
          ? prev
          : [...prev, { key, side, line: lineNumber, draftId: newDraftId() }],
      );
    },
    [changeKey, path],
  );
  const renderGutterUtility = useCallback(
    (hovered: Hovered) => (
      <AddCommentButton
        onClick={() => {
          const at = hovered();
          if (at) openComposer(at.side, at.lineNumber);
        }}
      />
    ),
    [openComposer],
  );
  const loose =
    context && lines.loose.length > 0 ? (
      <LineThread lineKey="file" entries={lines.loose} inset={false} context={context} />
    ) : null;
  return {
    loose,
    annotations: lines.annotations as DiffAnnotation[],
    openComposer: context ? openComposer : undefined,
    renderAnnotation: context ? renderAnnotation : undefined,
    renderGutterUtility: context ? renderGutterUtility : undefined,
  };
}

/** True for files that never have text hunks to fetch (binary files and pure 0-change renames). */
function hasNoPatchBody(file: ChangeFile): boolean {
  return file.binary || (file.kind === "renamed" && file.additions === 0 && file.deletions === 0);
}

/** Why a ready file has no diff to draw. */
function emptyText(patch: FilePatch | null, file: ChangeFile, tooLarge: string | null): string {
  if (patch?.truncated)
    return (
      tooLarge ??
      "This diff is too large to show. Open the file on GitHub or in your editor to read it."
    );
  if (file.kind === "renamed" && file.previousPath) return `Renamed from ${file.previousPath}.`;
  return "No text to show. The file is binary or its contents did not change.";
}

/**
 * The path's patch paired with the head it was fetched for, or—while a newer
 * revision's patch loads in a new store—the last ready `{ entry, head }` this
 * card drew, so annotations and composers always stay aligned with the diff on
 * screen until the new patch replaces it.
 */
function useKeptPatch(
  store: PatchStore,
  path: string,
  head: string,
): { entry: PatchEntry | undefined; head: string } {
  const entry = usePatch(store, path);
  const [kept, setKept] = useState<{ entry: PatchEntry; head: string } | undefined>(() =>
    entry?.state === "ready" ? { entry, head } : undefined,
  );
  if (entry?.state === "ready" && (entry !== kept?.entry || head !== kept?.head)) {
    setKept({ entry, head });
  }
  if (entry && entry.state !== "loading") return { entry, head };
  return kept ?? { entry, head };
}

function PatchBody({
  changeKey,
  id,
  store,
  file,
  line,
  review,
  actions,
  head,
}: {
  changeKey: ChangeKey | null;
  /** The card's key in the store and column: its path, unless the view shows a path twice. */
  id: string;
  store: PatchStore;
  file: ChangeFile;
  line: number | null;
  /** The file's items and drafts; undefined when the view draws none (a commit's files). */
  review: FileReview | undefined;
  actions: ReviewActions | null;
  head: string;
}) {
  const noPatch = hasNoPatchBody(file);
  const { entry, head: patchHead } = useKeptPatch(store, id, head);
  const { mode, name } = useCodeTheme();
  const commenting = actions !== null;
  const wrap = useContext(WrapContext);
  const split = useContext(SplitContext);
  const tooLarge = useContext(TooLargeContext);
  const patch = !noPatch && entry?.state === "ready" ? entry.file : null;
  const parsed = useMemo(() => (patch ? parsePatch(patch.patch) : null), [patch]);
  const selected = useMemo(() => (line ? { start: line, end: line } : null), [line]);
  const notes = useLineAnnotations({
    changeKey,
    path: file.path,
    review,
    actions,
    head: noPatch ? head : patchHead,
    shown: patch && parsed ? patchLinesOf(patch) : null,
  });
  const openComposer = notes.openComposer;
  const options = useMemo(
    () => ({
      disableFileHeader: true,
      diffStyle: split ? ("split" as const) : ("unified" as const),
      stickyHeader: false,
      theme: name,
      themeType: mode,
      enableGutterUtility: commenting,
      overflow: wrap ? ("wrap" as const) : ("scroll" as const),
      // Tapping a diff line number opens the line-comment composer on touch devices
      // where Pierre's hover-only gutter "+" button is unreachable.
      onLineNumberClick: openComposer
        ? ({
            annotationSide,
            lineNumber,
          }: {
            annotationSide: "additions" | "deletions";
            lineNumber: number;
          }) => openComposer(annotationSide, lineNumber)
        : undefined,
      // workaround:source-control/shadow-code-sidebar-swipe begin
      onPostRender: recheckCodeSwipe,
      // workaround:source-control/shadow-code-sidebar-swipe end
    }),
    [mode, name, commenting, wrap, split, openComposer],
  );
  if (noPatch)
    return (
      <>
        {notes.loose}
        <p
          data-testid="sc-patch-empty"
          className="m-0 border-t border-solid border-border-hairline bg-surface-recessed px-3 py-2 text-[11px] leading-4 text-muted-foreground"
        >
          {emptyText(null, file, tooLarge)}
        </p>
      </>
    );
  if (!entry || entry.state === "loading")
    return (
      <Skeleton
        aria-busy="true"
        aria-label={`Loading ${file.path}`}
        data-testid="sc-patch-loading"
        className="rounded-none border-t border-solid border-border-hairline"
        style={{ height: reservedHeight(file) }}
      />
    );
  if (entry.state === "failed")
    return (
      <PatchesProblem
        text={entry.message}
        onRetry={() => store.request(id, file.additions + file.deletions > LARGE_FILE_LINES)}
      />
    );
  if (!patch || !parsed)
    return (
      <>
        {notes.loose}
        <p
          data-testid="sc-patch-empty"
          className="m-0 border-t border-solid border-border-hairline bg-surface-recessed px-3 py-2 text-[11px] leading-4 text-muted-foreground"
        >
          {emptyText(patch, file, tooLarge)}
        </p>
      </>
    );
  return (
    <div
      // workaround:source-control/shadow-code-sidebar-swipe begin
      ref={guardCodeSwipe}
      // workaround:source-control/shadow-code-sidebar-swipe end
      data-testid="sc-patch"
      className="min-w-0 border-t border-solid border-border-hairline [--diffs-font-family:var(--font-mono,ui-monospace,monospace)] [--diffs-font-size:12px] [--diffs-line-height:20px]"
    >
      {notes.loose}
      {patch.truncated ? (
        <p className="m-0 border-b border-solid border-border-hairline px-3 py-1 text-[11px] leading-4 text-warning">
          This diff is too large to show in full.
        </p>
      ) : null}
      <FileDiff
        key={parsed.cacheKey}
        fileDiff={parsed}
        options={options}
        selectedLines={selected}
        lineAnnotations={notes.annotations}
        renderAnnotation={notes.renderAnnotation}
        renderGutterUtility={notes.renderGutterUtility}
      />
    </div>
  );
}

/** Compact summary of open findings/comments and pending drafts for a collapsed file header. */
function collapsedReviewSummary(review: FileReview | undefined): string | null {
  if (!review) return null;
  let findings = 0;
  let comments = 0;
  let drafts = 0;
  for (const entry of review.entries) {
    if (entry.kind === "draft") {
      drafts += 1;
    } else {
      if (entry.item.state === "open") {
        if (entry.item.priority !== null) findings += 1;
        else comments += 1;
      }
      drafts += entry.replies.length;
    }
  }
  const parts = [
    findings > 0 ? plural(findings, "finding") : null,
    comments > 0 ? plural(comments, "comment") : null,
    drafts > 0 ? plural(drafts, "draft") : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}

function FileSummary({
  file,
  collapsedSummary,
  commentsUnread,
  canComment,
}: {
  file: ChangeFile;
  collapsedSummary: string | null;
  commentsUnread: boolean;
  canComment: boolean;
}) {
  const collapsedTag = collapsedReason(file);
  return (
    <>
      {commentsUnread ? (
        <Skeleton aria-label="Reading comments" className="h-4 w-16 shrink-0" />
      ) : collapsedSummary ? (
        <Badge
          variant="count"
          data-testid="sc-file-collapsed-counts"
          title={collapsedSummary}
          className="max-w-1/3 shrink-0"
        >
          {collapsedSummary}
        </Badge>
      ) : null}
      {collapsedTag ? (
        <span className="hidden shrink-0 text-xs text-muted-foreground @lg/file:inline">
          {collapsedTag}
        </span>
      ) : null}
      {file.binary ? (
        <span className="shrink-0 text-[11px] text-(--tertiary-foreground)">Binary</span>
      ) : (
        <span
          className={cx(
            "shrink-0 font-mono text-xs whitespace-nowrap tabular-nums",
            canComment && "@max-[348px]/file:pointer-coarse:hidden @max-[348px]/file:max-md:hidden",
          )}
        >
          <span className="text-success-foreground">+{file.additions}</span>{" "}
          <span className="text-destructive-text">−{file.deletions}</span>
        </span>
      )}
    </>
  );
}

/** Where a card's viewed box writes; one stable function for every card. */
export type OnViewed = (file: ChangeFile, viewed: boolean) => void;

function FileTools({
  file,
  store,
  head,
  commentKey,
  viewed,
  onViewed,
}: {
  file: ChangeFile;
  store: PatchStore;
  head: string;
  commentKey: ChangeKey | null;
  viewed: boolean | null;
  onViewed: OnViewed | undefined;
}) {
  return (
    <>
      <CopyValue
        value={file.path}
        kind="file path"
        className="pointer-fine:opacity-0 pointer-fine:group-hover/file:opacity-100 pointer-fine:focus-visible:opacity-100"
      />
      {commentKey ? (
        <LinePicker key={head} changeKey={commentKey} path={file.path} head={head} store={store} />
      ) : null}
      {viewed !== null && onViewed ? (
        <Checkbox
          checked={viewed}
          label={`Viewed ${file.path}`}
          testId="sc-viewed-check"
          // The label is the hit area: 44px under a finger, the box still 16px.
          className="h-8 px-1.5 text-xs font-normal text-muted-foreground hover:text-foreground max-md:h-11 pointer-coarse:h-11"
          onChange={(next) => onViewed(file, next)}
        >
          <span className="hidden @lg/file:inline">Viewed</span>
        </Checkbox>
      ) : null}
    </>
  );
}

export const FileCard = memo(function FileCard({
  changeKey = null,
  id: givenId,
  file,
  open,
  store,
  line,
  onToggle,
  eager,
  review,
  commentsUnread = false,
  actions,
  head,
  note = null,
  viewed = null,
  onViewed,
}: {
  /** The owning Change, for persisted composer drafts; null when non-annotated. */
  changeKey?: ChangeKey | null;
  /** The card's key in the store, the column and `onToggle`; the path when omitted. */
  id?: string;
  file: ChangeFile;
  open: boolean;
  store: PatchStore;
  line: number | null;
  onToggle: (path: string) => void;
  review: FileReview | undefined;
  /** The Change's comments are not all in yet, so the card has no count of them. */
  commentsUnread?: boolean;
  actions: ReviewActions | null;
  head: string;
  /** The first cards draw at once; the rest wait for the observer to say they are near. */
  eager: boolean;
  /** The guide's line on what the file does in this change. */
  note?: string | null;
  /** Whether the file is marked viewed at its blob; null draws no box (no blob known, or a commit's files). */
  viewed?: boolean | null;
  onViewed?: OnViewed;
}) {
  const id = givenId ?? file.path;
  const column = useContext(ColumnContext);
  // Sorting or filtering can change the first screen before the observer reports.
  const [near, setNear] = useState<boolean | null>(null);
  const hasDraft = useHasOpenComposer(changeKey, file.path);
  const mounted = (near ?? eager) || hasDraft;
  const noPatch = hasNoPatchBody(file);
  const watchRef = useCallback(
    (element: HTMLElement | null) => column?.watch(id, element, setNear),
    [column, id],
  );
  const large = file.additions + file.deletions > LARGE_FILE_LINES;
  useEffect(() => {
    if (open && mounted && !noPatch) store.request(id, large);
  }, [open, mounted, noPatch, store, id, large]);
  const collapsedSummary = !open ? collapsedReviewSummary(review) : null;
  const commentKey = open && !noPatch && actions ? changeKey : null;
  // `overflow-clip` preserves rounded corners without creating a scroll container, so sticky headers work.
  const card =
    "min-w-0 overflow-clip rounded-lg border border-solid border-border-hairline bg-background";
  // Far from the view (with no active composer) a card is one box of its last height: a 300-file change stays a few thousand nodes.
  if (!mounted)
    return (
      <section
        ref={watchRef}
        data-testid="sc-file-card"
        data-path={file.path}
        data-open={open}
        aria-label={file.path}
        className={card}
        style={{ height: column?.heights.get(heightKey(id, open)) ?? farHeight(file, open) }}
      />
    );
  return (
    <section
      ref={watchRef}
      data-testid="sc-file-card"
      data-path={file.path}
      data-open={open}
      data-viewed={viewed ?? undefined}
      aria-label={file.path}
      className={card}
    >
      {/* The card clips the corners at rest. Keep the pinned surface full-width and
          brighten only that layer: raised and recessed swap order across themes. */}
      <div className="group/file @container/file sticky top-0 z-[1] flex min-h-10 min-w-0 items-center pe-1.5 max-md:min-h-11 pointer-coarse:min-h-11 max-md:pe-0 pointer-coarse:pe-0 before:absolute before:inset-0 before:-z-10 before:bg-surface-recessed-solid hover:before:brightness-[1.03] dark:hover:before:brightness-115">
        <button
          type="button"
          aria-expanded={open}
          title={file.previousPath ? file.previousPath + " → " + file.path : file.path}
          onClick={() => onToggle(id)}
          className="flex min-h-10 min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent py-1.5 ps-2.5 pe-2 text-start text-[13px] leading-4 focus-visible:-outline-offset-2 max-md:min-h-11 pointer-coarse:min-h-11"
        >
          <Chevron
            className={cx(
              "shrink-0 transition-transform duration-150 motion-reduce:transition-none",
              !open && "-rotate-90",
            )}
          />
          <FileStatus kind={file.kind} />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5 @3xl/file:flex-row @3xl/file:items-baseline @3xl/file:gap-3">
            <span className="flex min-w-0">
              <FileName path={file.path} />
            </span>
            {note ? (
              <span
                title={note}
                className="min-w-0 truncate text-xs text-muted-foreground @3xl/file:flex-1"
                data-testid="sc-file-note"
              >
                {note}
              </span>
            ) : null}
          </span>
          <FileSummary
            file={file}
            collapsedSummary={collapsedSummary}
            commentsUnread={commentsUnread}
            canComment={commentKey !== null}
          />
        </button>
        <FileTools
          file={file}
          store={store}
          head={head}
          commentKey={commentKey}
          viewed={viewed}
          onViewed={onViewed}
        />
      </div>
      {open ? (
        <PatchBody
          changeKey={changeKey}
          id={id}
          store={store}
          file={file}
          line={line}
          review={review}
          actions={actions}
          head={head}
        />
      ) : null}
    </section>
  );
});

const CHASE_TIMEOUT_MS = 4000;
const MAX_REESTIMATES = 3;

/** Inspects Pierre's rendered line range inside a card to refine scroll estimates when virtualized. */
function renderedLineBounds(
  card: Element,
): { min: { line: number; top: number }; max: { line: number; top: number } } | null {
  const shadow = card.querySelector("diffs-container")?.shadowRoot;
  const nodes = shadow?.querySelectorAll("[data-line]") ?? card.querySelectorAll("[data-line]");
  let min: { line: number; top: number } | null = null;
  let max: { line: number; top: number } | null = null;
  for (const node of nodes) {
    const raw = node.getAttribute("data-line");
    if (!raw) continue;
    const line = Number(raw);
    if (!Number.isFinite(line)) continue;
    const rect = node.getBoundingClientRect();
    if (rect.height <= 0) continue;
    if (!min || line < min.line) min = { line, top: rect.top };
    if (!max || line > max.line) max = { line, top: rect.top };
  }
  return min && max ? { min, max } : null;
}

/** Estimates and scrolls toward `item`'s diff line when Pierre hasn't mounted the annotation yet. */
function estimateAnnotationScroll(
  item: Spot,
  card: Element,
  box: HTMLElement,
  patch: FilePatch,
  estimates: number,
  column: Column,
): boolean {
  if (item.anchor.line === null) return false;
  const boxTop = box.getBoundingClientRect().top;
  const bounds = estimates > 0 ? renderedLineBounds(card) : null;
  if (bounds && item.anchor.line < bounds.min.line) {
    const offset = bounds.min.top - boxTop + (item.anchor.line - bounds.min.line) * 20;
    box.scrollTo({ top: Math.max(0, box.scrollTop + offset - box.clientHeight / 3) });
    column.repin();
    return true;
  }
  if (bounds && item.anchor.line > bounds.max.line) {
    const offset = bounds.max.top - boxTop + (item.anchor.line - bounds.max.line) * 20;
    box.scrollTo({ top: Math.max(0, box.scrollTop + offset - box.clientHeight / 3) });
    column.repin();
    return true;
  }
  if (estimates > 0) return false;
  const row = patchLinesOf(patch).rows.get(lineKey(annotationSide(item.anchor), item.anchor.line));
  if (row === undefined) return false;
  const top = card.getBoundingClientRect().top - boxTop;
  box.scrollTo({ top: Math.max(0, box.scrollTop + top + 36 + row * 20 - box.clientHeight / 3) });
  column.repin();
  return true;
}

/**
 * After a card is revealed, watches the card via MutationObserver and its
 * PatchStore entry so the column scrolls to an item's annotation as soon as
 * Pierre renders it, without spinning a continuous rAF loop. Re-estimates
 * scroll if Pierre's virtualized line window is still above or below the target
 * line. Returns a disposer cancelled by a newer reveal or unmount.
 */
function chaseAnnotation(
  item: Spot,
  column: Column,
  scroller: RefObject<HTMLElement | null>,
  store: PatchStore,
  live: () => boolean,
): () => void {
  const file = item.anchor.path;
  let disposed = false;
  let estimates = 0;
  let rafId: number | null = null;
  let observedCard: Element | null = null;
  let observer: MutationObserver | null = null;
  let unsubscribeStore: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    if (rafId !== null) cancelAnimationFrame(rafId);
    if (timer !== null) clearTimeout(timer);
    observer?.disconnect();
    unsubscribeStore?.();
    observer = null;
    unsubscribeStore = null;
  };

  const schedule = () => {
    if (disposed || rafId !== null) return;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      attempt();
    });
  };

  const watchCard = (card: Element) => {
    if (card === observedCard || typeof MutationObserver === "undefined") return;
    observer?.disconnect();
    observedCard = card;
    observer = new MutationObserver(schedule);
    observer.observe(card, { childList: true, subtree: true });
  };

  const attempt = () => {
    if (disposed || !live()) {
      cleanup();
      return;
    }
    const card = column.cards.get(file);
    const box = scroller.current;
    if (!card || !box) return;
    watchCard(card);
    const target = [...card.querySelectorAll("[data-sc-anchor]")].find(
      (element) => element.getAttribute("data-sc-anchor") === item.id,
    );
    // An annotation Pierre has not drawn into its slot has no box yet.
    if (target && target.getClientRects().length > 0) {
      if (item.id.startsWith("composer:")) {
        target.querySelector("textarea")?.focus({ preventScroll: true });
      }
      const offset = target.getBoundingClientRect().top - box.getBoundingClientRect().top;
      box.scrollTo({ top: box.scrollTop + offset - Math.round(box.clientHeight / 4) });
      column.repin();
      cleanup();
      return;
    }
    const patch = store.get(file);
    if (patch?.state === "failed") {
      cleanup();
      return;
    }
    if (estimates < MAX_REESTIMATES && patch?.state === "ready" && patch.file) {
      if (estimateAnnotationScroll(item, card, box, patch.file, estimates, column)) {
        estimates += 1;
      }
    }
  };

  unsubscribeStore = store.subscribe(file, schedule);
  timer = setTimeout(cleanup, CHASE_TIMEOUT_MS);
  schedule();
  return cleanup;
}

/** The Change's review by file, for the Files tab; none for a commit's files. */
export function useFileReviews(
  annotate: boolean,
  changeKey: ChangeKey,
  head: string,
  pr?: PullRequestRead,
) {
  const { review, stable, error, refetch } = useChangeReview(annotate ? changeKey : null);
  const state = !review ? "unread" : pr ? commentsState(review.forge, pr) : "read";
  const problem = state === "failed" ? review?.forge.problem : null;
  const failure = error ?? (problem ? describeProblem(problem) : null);
  const writes = useReviewActions(changeKey);
  const [fileReviews] = useState(() => new FileReviewInterner());
  const byPath = useMemo(
    () => (annotate ? fileReviews.build(stable, head) : null),
    [annotate, fileReviews, stable, head],
  );
  return {
    byPath,
    actions: annotate ? writes : null,
    viewer: stable.viewer,
    /** The comments are not all in yet. */
    unread: annotate && state === "unread" && failure === null,
    /** Above the cards: why the comments that belong between their lines are missing. */
    note:
      failure === null ? null : (
        <PatchesProblem
          text={`Couldn't read the comments. ${failure}`}
          onRetry={error === null && pr ? pr.retry : refetch}
        />
      ),
  };
}

export type FileReviews = ReturnType<typeof useFileReviews>;

/** Answers the rail's picks while this column can show them: the card is picked, then its annotation chased. */
export function useAttachReveal({
  annotate,
  files,
  pick,
  column,
  scroller,
  store,
}: {
  annotate: boolean;
  files: readonly ChangeFile[] | null;
  /** Opens a file's card and scrolls to it, as a pick in the tree does. */
  pick: (path: string) => void;
  column: Column;
  scroller: RefObject<HTMLElement | null>;
  store: PatchStore;
}) {
  const focus = useContext(FocusContext);
  // Revealing a filtered file changes the picker. Keep chasing the same
  // annotation through that update, until the file or its revision changes.
  const pickFile = useEffectEvent(pick);
  const chase = useRef(0);
  const cancelChase = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!focus || !annotate || !files) return;
    const detach = focus.attach((item) => {
      cancelChase.current?.();
      cancelChase.current = null;
      if (!files.some((entry) => entry.path === item.anchor.path)) {
        toast.info(`${item.anchor.path} is no longer in this diff.`);
        return;
      }
      pickFile(item.anchor.path);
      const token = ++chase.current;
      cancelChase.current = chaseAnnotation(
        item,
        column,
        scroller,
        store,
        () => token === chase.current,
      );
    });
    return () => {
      detach();
      cancelChase.current?.();
      cancelChase.current = null;
    };
  }, [focus, annotate, files, column, scroller, store]);
}

// ── Shared by the Files and Guided tabs ───────────────────────────────

export type OpenDefaults = {
  viewed?: ReadonlySet<string>;
  hasDraft?: (path: string) => boolean;
  fileByPath?: ReadonlyMap<string, ChangeFile>;
};

/**
 * Which cards are open, by path: generated files, test data, pure renames, and
 * already-viewed files start collapsed unless an explicit user toggle or an
 * open unsaved composer overrides them.
 */
export function useOpenState(defaultsRef?: RefObject<OpenDefaults>) {
  const [openState, setOpenState] = useState<Readonly<Record<string, boolean>>>({});
  const toggle = useCallback(
    (file: string) =>
      setOpenState((state) => {
        const defaults = defaultsRef?.current;
        const target = defaults?.fileByPath?.get(file) ?? file;
        const currentlyOpen = isOpen(
          state,
          target,
          defaults?.viewed?.has(file) ?? false,
          defaults?.hasDraft?.(file) ?? false,
        );
        return { ...state, [file]: !currentlyOpen };
      }),
    [defaultsRef],
  );
  const setOpen = useCallback(
    (file: string, open: boolean) =>
      setOpenState((state) => (state[file] === open ? state : { ...state, [file]: open })),
    [],
  );
  const setManyOpen = useCallback(
    (paths: readonly string[], open: boolean) =>
      setOpenState((state) => {
        let changed = false;
        const next: Record<string, boolean> = { ...state };
        for (const path of paths) {
          if (next[path] !== open) {
            next[path] = open;
            changed = true;
          }
        }
        return changed ? next : state;
      }),
    [],
  );
  return { openState, toggle, setOpen, setManyOpen };
}

export function isOpen(
  openState: Readonly<Record<string, boolean>>,
  fileOrPath: string | ChangeFile,
  viewed = false,
  hasDraft = false,
): boolean {
  const path = typeof fileOrPath === "string" ? fileOrPath : fileOrPath.path;
  return openState[path] ?? (hasDraft || (!startsCollapsed(fileOrPath) && !viewed));
}

/**
 * Opens a file's card and scrolls the column to it: on a pick in the tree or
 * the toolbar, and once for the file a link names when the files are known (and
 * again on back/forward). Returns the pick, which also tells the page.
 */
export function useRevealFile({
  column,
  scroller,
  ensureVisible,
  setOpen,
  onCurrent,
  path,
  known,
  onPath,
}: {
  column: Column;
  scroller: RefObject<HTMLElement | null>;
  ensureVisible: (path: string) => void;
  setOpen: (path: string, open: boolean) => void;
  onCurrent: (path: string) => void;
  path: string | null;
  known: boolean;
  onPath: (path: string) => void;
}): (path: string) => void {
  const reveal = useCallback(
    (file: string) => {
      ensureVisible(file);
      setOpen(file, true);
      onCurrent(file);
      // On the reader's action, after the card has opened.
      // Only the diff column scrolls: `scrollIntoView` would also scroll bb's page around it.
      requestAnimationFrame(() => {
        const card = column.cards.get(file);
        const box = scroller.current;
        if (!card || !box) return;
        const offset = card.getBoundingClientRect().top - box.getBoundingClientRect().top;
        box.scrollTo({ top: box.scrollTop + offset });
        column.pin(file, box);
      });
    },
    [column, scroller, ensureVisible, setOpen, onCurrent],
  );
  // A new request shows the path again, even one already revealed and since scrolled away from.
  const request = useContext(RevealRequestContext);
  const revealed = useRef<{ path: string; request: number } | null>(null);
  // Changes to the filter or viewed set must not re-open an old link.
  const followLink = useEffectEvent(reveal);
  useEffect(() => {
    if (!path) {
      revealed.current = null;
      return;
    }
    if (!known) return;
    if (revealed.current?.path === path && revealed.current.request === request) return;
    revealed.current = { path, request };
    followLink(path);
  }, [known, path, request]);
  return useCallback(
    (file: string) => {
      revealed.current = { path: file, request };
      reveal(file);
      onPath(file);
    },
    [onPath, reveal, request],
  );
}

const NOT_VIEWED: ReadonlySet<string> = new Set();

/**
 * The Change's files at a revision. There is no answer until the marks that fold and tick the
 * cards are settled too, so a card never opens, then folds under the reader.
 */
export function useFilesRead(changeKey: ChangeKey, revision: ReviewRevision, settled: boolean) {
  const read = answerOf(
    useRpcQuery({
      contract: sourceControlContract,
      method: "changeFiles",
      input: { key: changeKey, revision },
    }),
  );
  const answer = settled ? read.answer : null;
  const loading = !answer && read.failure === null;
  /** `navigation` of a column with no files to go to yet. */
  const noFiles = loading ? ("loading" as const) : null;
  return { ...read, answer, loading, noFiles };
}
export type FilesRead = ReturnType<typeof useFilesRead>;

/**
 * Viewed marks at this head for the cards: `of(file)` is the box's state, or
 * null when it cannot be marked: its blob is unknown, or the marks are not `known`, as for
 * a commit's files. Marking a file viewed collapses its card.
 */
export function useViewed(
  key: ChangeKey | null,
  { view }: GuideRead,
  files: readonly ChangeFile[] | null,
  setOpen: (path: string, open: boolean) => void,
  setManyOpen: (paths: readonly string[], open: boolean) => void,
) {
  const write = useViewedActions(key ?? ("" as ChangeKey));
  const marks = view?.viewed;
  const set = useMemo(
    () => (files && marks ? viewedAtHead(files, marks) : NOT_VIEWED),
    [files, marks],
  );
  const onViewed = useCallback<OnViewed>(
    (file, viewed) => {
      const blob = viewedBlob(file);
      if (blob === null) return;
      write.setViewed(file.path, blob, viewed);
      if (viewed) setOpen(file.path, false);
    },
    [write, setOpen],
  );
  const onViewedGroup = useCallback(
    (groupFiles: readonly ChangeFile[], viewed: boolean) => {
      const batch: { path: string; blob: string }[] = [];
      for (const file of groupFiles) {
        const blob = viewedBlob(file);
        if (blob !== null) batch.push({ path: file.path, blob });
      }
      if (batch.length === 0) return;
      write.setViewedBatch(batch, viewed);
      if (viewed) {
        setManyOpen(
          batch.map((mark) => mark.path),
          false,
        );
      }
    },
    [write, setManyOpen],
  );
  const known = marks !== undefined;
  const of = useCallback(
    (file: ChangeFile) => (known && viewedBlob(file) !== null ? set.has(file.path) : null),
    [known, set],
  );
  return { set, known, of, onViewed, onViewedGroup };
}

// ── The view ───────────────────────────────────────────────────────────

/** The reader's display choices survive tab changes. Automatic wrapping still follows the column. */
function useDiffPreference(key: string) {
  const [choice, setChoice] = useState(() => {
    try {
      const value = localStorage.getItem(key);
      return value === "on" ? true : value === "off" ? false : null;
    } catch {
      return null;
    }
  });
  const set = (on: boolean) => {
    setChoice(on);
    try {
      localStorage.setItem(key, on ? "on" : "off");
    } catch {
      // The choice still applies in this column when storage is unavailable.
    }
  };
  return [choice, set] as const;
}

/**
 * The column Pierre virtualizes against. Its size and scroll come from the
 * virtualizer's own observers; nothing is measured on mount.
 */
export function DiffColumn({
  scroller,
  navigation,
  bar,
  children,
}: {
  scroller: RefObject<HTMLDivElement | null>;
  /** Absent for a patch file, null with no files to go to. */
  navigation?: FileNavigation | "loading" | null;
  bar?: ReactNode;
  children: ReactNode;
}) {
  const [virtualizer] = useState(() => new Virtualizer());
  const parentWrap = useContext(WrapContext);
  const columnWidth = useWidth(scroller, true);
  const [splitChoice, setSplit] = useDiffPreference("source-control:split");
  const [wrapChoice, setWrap] = useDiffPreference("source-control:wrap");
  const canSplit = navigation !== undefined && columnWidth !== null && columnWidth >= 680;
  const split = canSplit && Boolean(splitChoice);
  const autoWrap = columnWidth === null ? parentWrap : columnWidth < DIFF_WRAP * (split ? 2 : 1);
  const wrap = navigation === undefined ? autoWrap : (wrapChoice ?? autoWrap);
  useLayoutEffect(() => {
    const element = scroller.current;
    // Pierre observes the column with both; an engine without them (tests) draws diffs unvirtualized.
    if (
      !element ||
      typeof IntersectionObserver === "undefined" ||
      typeof ResizeObserver === "undefined"
    )
      return;
    // The diffs mounted before this ran wait in its queue until now.
    virtualizer.setup(element);
    return () => virtualizer.cleanUp();
  }, [virtualizer, scroller]);
  const body = (
    <SplitContext.Provider value={split}>
      <WrapContext.Provider value={wrap}>
        <VirtualizerContext.Provider value={virtualizer}>
          <ReviewScroller
            scroller={scroller}
            bar={bar}
            testId="sc-diff-column"
            className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {children}
          </ReviewScroller>
        </VirtualizerContext.Provider>
      </WrapContext.Provider>
    </SplitContext.Provider>
  );
  if (navigation === undefined) return body;
  return (
    <FileWorkspace
      navigation={navigation}
      display={{
        split,
        canSplit,
        wrap,
        toggleSplit: () => setSplit(!split),
        toggleWrap: () => setWrap(!wrap),
      }}
    >
      {body}
    </FileWorkspace>
  );
}

/** Subscribes to `reading` for the Files tree so scrolling never re-renders all FileCards. */
const ReadingFileTree = memo(function ReadingFileTree({
  files,
  viewed,
  reading,
  onSelect,
}: {
  files: readonly ChangeFile[];
  viewed?: ReadonlySet<string>;
  reading: Reading;
  onSelect: (path: string) => void;
}) {
  const current = useSyncExternalStore(reading.subscribe, reading.get, reading.get);
  return <FileTree files={files} viewed={viewed} current={current} onSelect={onSelect} />;
});

/** Before there are cards: loading, a failed read, or a change with no files. */
export function FilesState({ failure, loading, retry }: FilesRead) {
  if (failure !== null) return <PatchesProblem text={failure} onRetry={retry} />;
  if (loading) return <FileRowsSkeleton rows={6} label="Loading files…" />;
  return (
    <EmptyState
      className="my-6"
      messageClassName="m-0"
      message="This change has no file changes."
    />
  );
}

function FilesTreeSidebar({
  files,
  loading,
  viewed,
  reading,
  onSelect,
}: {
  files: readonly ChangeFile[] | null;
  loading: boolean;
  viewed?: ReadonlySet<string>;
  reading: Reading;
  onSelect: (path: string) => void;
}) {
  return (
    <aside
      aria-label={files ? plural(files.length, "file") : "Files"}
      className="flex w-68 shrink-0 flex-col overflow-y-auto overscroll-contain border-e border-solid border-border-hairline [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {files ? (
        <ReadingFileTree files={files} viewed={viewed} reading={reading} onSelect={onSelect} />
      ) : loading ? (
        <FileRowsSkeleton rows={8} label="Loading files…" />
      ) : null}
    </aside>
  );
}

type CardListProps = {
  files: readonly ChangeFile[];
  grouped: boolean;
  cardChangeKey: ChangeKey | null;
  openState: Readonly<Record<string, boolean>>;
  viewed: ReturnType<typeof useViewed>;
  hasDraft: (filePath: string) => boolean;
  store: PatchStore;
  path: string | null;
  line: number | null;
  toggle: (path: string) => void;
  onToggleGroupOpen: (groupFiles: readonly ChangeFile[], open: boolean) => void;
  reviews: FileReviews;
  head: string;
  more: boolean;
};

function FilesCardList({
  files,
  grouped,
  cardChangeKey,
  openState,
  viewed,
  hasDraft,
  store,
  path,
  line,
  toggle,
  onToggleGroupOpen,
  reviews,
  head,
  more,
}: CardListProps) {
  const sections = useMemo(() => (grouped ? groupByCategory(files) : null), [grouped, files]);
  let cardIndex = 0;
  const renderCard = (file: ChangeFile) => {
    const eager = cardIndex++ < EAGER_CARDS;
    return (
      <FileCard
        key={file.path}
        changeKey={cardChangeKey}
        eager={eager}
        file={file}
        open={isOpen(openState, file, viewed.set.has(file.path), hasDraft(file.path))}
        store={store}
        line={file.path === path ? line : null}
        onToggle={toggle}
        review={reviews.byPath?.get(file.path)}
        commentsUnread={reviews.unread}
        actions={reviews.actions}
        head={head}
        viewed={viewed.of(file)}
        onViewed={viewed.onViewed}
      />
    );
  };
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {sections
        ? sections.map((section) => {
            const allOpen = section.files.every((file) =>
              isOpen(openState, file, viewed.set.has(file.path), hasDraft(file.path)),
            );
            return (
              <Fragment key={section.category}>
                <CategoryGroupHeader
                  category={section.category}
                  files={section.files}
                  viewed={viewed.set}
                  allOpen={allOpen}
                  canMarkViewed={viewed.known}
                  onToggleOpen={onToggleGroupOpen}
                  onMarkViewed={viewed.onViewedGroup}
                />
                {section.files.map(renderCard)}
              </Fragment>
            );
          })
        : files.map(renderCard)}
      {more ? (
        <p className="m-0 text-xs leading-4 text-muted-foreground">
          More files than bb lists here. Open the pull request on GitHub for the rest.
        </p>
      ) : null}
    </div>
  );
}

function FilesColumnBody({
  onReset,
  read,
  files,
  ...list
}: {
  onReset: () => void;
  read: FilesRead;
  files: readonly ChangeFile[] | null;
} & Omit<CardListProps, "files" | "more">) {
  if (!read.answer?.files.length) return <FilesState {...read} />;
  if (!files?.length) return <FilteredOut onReset={onReset} />;
  return <FilesCardList {...list} files={files} more={read.answer.more} />;
}

/** Why the files have no viewed boxes, with a shimmer in its place while Try again runs. */
function MarksNotice({ guide: { view, error, refetch } }: { guide: GuideRead }) {
  if (view) return null;
  if (error === null) return <Skeleton className="m-2 h-14" />;
  return (
    <PatchesProblem
      text={`Couldn't read your viewed files. ${error}`}
      onRetry={() => void refetch()}
    />
  );
}

export function FilesView({
  changeKey,
  revision,
  path,
  line,
  onPath,
  lead,
  bar,
  showTree,
  annotate = false,
  pr,
}: {
  changeKey: ChangeKey;
  revision: ReviewRevision;
  /** Draw the Change's review items and drafts on its lines (the Files tab, not a commit's files). */
  annotate?: boolean;
  /** The file the link names, scrolled to once the files are known. */
  path: string | null;
  line: number | null;
  /** The reader picked a file in the tree. */
  onPath: (path: string) => void;
  /** Drawn above the cards, inside the scrolling column (the commit list on a narrow page). */
  lead?: ReactNode;
  bar?: ReactNode;
  showTree: boolean;
  /** The Change's pull request, whose comments `annotate` draws. */
  pr?: PullRequestRead;
}) {
  const guide = useGuide(annotate ? changeKey : null);
  const read = useFilesRead(changeKey, revision, guide.settled);
  const { answer, loading } = read;
  const files = useMemo(() => (answer ? readingOrder(answer.files) : null), [answer]);
  const store = usePatchStore(changeKey, revision);
  const defaultsRef = useRef<OpenDefaults>({});
  const { openState, toggle, setOpen, setManyOpen } = useOpenState(defaultsRef);
  const viewed = useViewed(annotate ? changeKey : null, guide, files, setOpen, setManyOpen);
  const { filters, fileByPath, visibleFiles, grouped, ensureVisible } = useCategoryFilterState(
    files,
    viewed.known ? viewed.set : null,
  );
  const [reading] = useState(() => new Reading(path));
  const scroller = useRef<HTMLDivElement>(null);
  const column = useColumn(scroller, reading.set, revisionId(changeKey, revision));
  const pick = useRevealFile({
    column,
    scroller,
    ensureVisible,
    setOpen,
    onCurrent: reading.set,
    path,
    known: files !== null,
    onPath,
  });
  const hasDraft = useCallback(
    (filePath: string) => (annotate ? hasOpenComposer(changeKey, filePath) : false),
    [annotate, changeKey],
  );
  useLayoutEffect(() => {
    defaultsRef.current = { viewed: viewed.set, hasDraft, fileByPath };
  });
  const onToggleGroupOpen = useCallback(
    (groupFiles: readonly ChangeFile[], open: boolean) => {
      setManyOpen(
        groupFiles.map((file) => file.path),
        open,
      );
    },
    [setManyOpen],
  );

  const reviews = useFileReviews(annotate, changeKey, revision.head, pr);
  // A rail row scrolls the diff to its item: the card first, then the item once its patch draws.
  useAttachReveal({ annotate, files, pick, column, scroller, store });
  const cardChangeKey = annotate ? changeKey : null;
  const hasFiles = Boolean(files?.length);

  return (
    <ColumnContext.Provider value={column}>
      <div className="flex min-h-0 min-w-0 flex-1" data-testid="sc-files">
        {showTree ? (
          <FilesTreeSidebar
            files={visibleFiles}
            loading={loading}
            viewed={viewed.set}
            reading={reading}
            onSelect={pick}
          />
        ) : null}
        <DiffColumn
          scroller={scroller}
          bar={bar}
          navigation={
            hasFiles && visibleFiles
              ? {
                  files: visibleFiles,
                  reading,
                  filters,
                  onPick: pick,
                  setOpen: setManyOpen,
                }
              : read.noFiles
          }
        >
          <div className="flex min-w-0 flex-col gap-3 p-3 @lg/diff:p-4 @3xl/diff:px-6">
            {lead}
            {hasFiles ? reviews.note : null}
            {hasFiles && annotate ? <MarksNotice guide={guide} /> : null}
            <ViewerContext.Provider value={reviews.viewer}>
              <FilesColumnBody
                onReset={filters.reset}
                files={visibleFiles}
                grouped={grouped}
                cardChangeKey={cardChangeKey}
                openState={openState}
                viewed={viewed}
                hasDraft={hasDraft}
                store={store}
                path={path}
                line={line}
                toggle={toggle}
                onToggleGroupOpen={onToggleGroupOpen}
                reviews={reviews}
                head={revision.head}
                read={read}
              />
            </ViewerContext.Provider>
          </div>
        </DiffColumn>
      </div>
    </ColumnContext.Provider>
  );
}

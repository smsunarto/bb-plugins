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
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
// workaround:source-control/shadow-code-sidebar-swipe begin
import { guardCodeSwipe, recheckCodeSwipe } from "../code-swipe.ts";
// workaround:source-control/shadow-code-sidebar-swipe end
import { describeProblem, type FilePatch } from "../../core/change.ts";
import { readingOrder, viewedAtHead, viewedBlob } from "../../core/guide.ts";
import type { ChangeKey } from "../../core/ids.ts";
import type { Anchor } from "../../core/items.ts";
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { Button } from "@bb-plugins/ui/button";
import { useGuide, useViewedActions } from "../guide-data.ts";
import { useChangeReview, useReviewActions, type ReviewActions } from "../review-data.ts";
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
import { FileTree } from "./file-tree.tsx";
import { Chevron } from "./icons.tsx";
import { usePatch, usePatchStore, type PatchEntry, type PatchStore } from "./patches.ts";
import { RevealRequestContext } from "./hooks.ts";
import { ReviewScroller } from "./review-bar.tsx";
import { FocusContext, type Spot } from "./review-focus.ts";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { EmptyState } from "@bb-plugins/ui/empty-state";

// ── Near the viewport ──────────────────────────────────────────────────

/** Told when the card comes within AHEAD of the viewport, and when it leaves again. */
type Watch = (path: string, element: Element | null, onNear: (near: boolean) => void) => void;

export type Column = {
  watch: Watch;
  /** The cards by path, for scrolling to one. */
  cards: Map<string, Element>;
  /** Each card's last drawn height, so a far card keeps its place as one empty box. */
  heights: Map<string, number>;
  /**
   * Holds a picked card at the top of `box` while the cards around it
   * draw, until the reader scrolls themselves or the next pick. After a jump the
   * cards near the view draw and change height; the browser's scroll anchoring
   * then follows some node below the pick (it ignores a card whose own height
   * changes), carrying the column thousands of pixels past the picked file.
   */
  pin: (path: string, box: HTMLElement) => void;
  /** After scrolling a pinned column on the reader's behalf: hold the card where it now sits. */
  repin: () => void;
  /** Lets the column go, before scrolling it somewhere other than the pinned card. */
  unpin: () => void;
};

/** What the reader does to scroll the column themselves, which ends a pin. */
const OWN_SCROLL = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

/** How long after a pin a scroll it did not write is taken for the jump settling. */
const SETTLE_MS = 600;

export const ColumnContext = createContext<Column | null>(null);

/** Whether diffs wrap long lines: on a phone, where scrolling sideways hides the end of each line. */
export const WrapContext = createContext(false);
/** What a card says of a diff too large to draw, where the surface offers its own way to read it. */
export const TooLargeContext = createContext<string | null>(null);

/** Cards drawn before the observer reports: about a screen of them. */
export const EAGER_CARDS = 8;

/** How far ahead of the viewport a card asks for its patch, and draws at all. */
const AHEAD = "1200px 0px";

export function useColumn(
  scroller: RefObject<HTMLElement | null>,
  onCurrent: (path: string) => void,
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
    } | null = null;
    const offsetOf = (card: Element, box: HTMLElement) =>
      card.getBoundingClientRect().top - box.getBoundingClientRect().top;
    const hold = () => {
      if (!pinned) return;
      const drift = offsetOf(pinned.card, pinned.box) - pinned.at;
      if (Math.abs(drift) >= 1) pinned.box.scrollTop += drift;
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
      pinned.box.style.removeProperty("overflow-anchor");
      for (const type of OWN_SCROLL) pinned.box.removeEventListener(type, unpin);
      pinned.box.removeEventListener("scroll", onScroll);
      pinned = null;
    };
    const pin = (path: string, box: HTMLElement) => {
      unpin();
      const card = cards.get(path);
      if (!card) return;
      // At the column's top, even when the column ends too soon to put it there yet.
      pinned = { card, box, at: 0, settling: performance.now() + SETTLE_MS, wrote: box.scrollTop };
      // The pin does the anchoring; the browser's would fight it.
      box.style.setProperty("overflow-anchor", "none");
      for (const type of OWN_SCROLL) box.addEventListener(type, unpin, { passive: true });
      box.addEventListener("scroll", onScroll, { passive: true });
    };
    // Heights come from ResizeObserver entries, after layout: nothing is measured on demand.
    // A pin reads its card's place here too, after layout and before paint, so it never flickers.
    const sized =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver((entries) => {
            for (const entry of entries) {
              const path = paths.get(entry.target);
              const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
              if (path && height > 0) heights.set(path, height);
            }
            hold();
          });
    const paths = new Map<Element, string>();
    let ahead: IntersectionObserver | null = null;
    let top: IntersectionObserver | null = null;
    const pending: Element[] = [];
    const inBand = new Set<Element>();
    const setup = (root: HTMLElement) => {
      if (typeof IntersectionObserver === "undefined") return;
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
            if (!first || element.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING)
              first = element;
          const path = first ? paths.get(first) : undefined;
          if (path) current.current(path);
        },
        { root, rootMargin: "-8px 0px -70% 0px" },
      );
      for (const element of pending.splice(0)) {
        ahead.observe(element);
        top.observe(element);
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
      if (ahead && top) {
        ahead.observe(element);
        top.observe(element);
      } else pending.push(element);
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
      },
      teardown() {
        unpin();
        ahead?.disconnect();
        top?.disconnect();
        ahead = top = null;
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
  return 36 + 2 + (open ? reservedHeight(file) : 0);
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

type Composing = { side: "additions" | "deletions"; line: number } | null;
type Hovered = () => { lineNumber: number; side: "additions" | "deletions" } | undefined;

/**
 * A file's annotations: its entries by line, the composer the gutter's "+"
 * opens, and Pierre's render callbacks. Null `actions` draws none.
 */
function useLineAnnotations({
  path,
  review,
  actions,
  head,
  shown,
}: {
  path: string;
  review: FileReview | undefined;
  actions: ReviewActions | null;
  head: string;
  shown: PatchLines | null;
}) {
  const [composing, setComposing] = useState<Composing>(null);
  const context = useMemo<AnnotationContext | null>(
    () => (actions ? { actions, closeComposer: () => setComposing(null) } : null),
    [actions],
  );
  const composer = useMemo<ComposerEntry | null>(() => {
    if (!composing) return null;
    const anchor: Anchor = {
      path,
      line: composing.line,
      startLine: null,
      side: composing.side === "deletions" ? "LEFT" : "RIGHT",
      head,
    };
    return { kind: "composer", id: `composer:${composing.side}:${composing.line}`, anchor };
  }, [composing, path, head]);
  const [interner] = useState(() => new LineInterner());
  const lines = useMemo(() => {
    const entries: LineEntry[] = [...(review?.entries ?? NO_ENTRIES)];
    if (composer) entries.push(composer);
    return interner.build(entries, shown, head);
  }, [interner, review, composer, shown, head]);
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
  const openComposer = useCallback((side: "additions" | "deletions", lineNumber: number) => {
    setComposing({ side, line: lineNumber });
  }, []);
  const renderGutterUtility = useCallback(
    (hovered: Hovered) => (
      <AddCommentButton
        onClick={() => {
          const at = hovered();
          if (at) setComposing({ side: at.side, line: at.lineNumber });
        }}
      />
    ),
    [],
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
 * The path's patch, or, while a newer revision's patch loads in a new store,
 * the last one this card drew: a card that stays mounted across a new head
 * (the Guided tab's) keeps its diff and any open composer until the new
 * patch replaces them.
 */
function useKeptPatch(store: PatchStore, path: string): PatchEntry | undefined {
  const entry = usePatch(store, path);
  const [kept, setKept] = useState(entry?.state === "ready" ? entry : undefined);
  if (entry?.state === "ready" && entry !== kept) setKept(entry);
  return entry && entry.state !== "loading" ? entry : (kept ?? entry);
}

function PatchBody({
  id,
  store,
  file,
  line,
  review,
  actions,
  head,
}: {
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
  const entry = useKeptPatch(store, id);
  const { mode, name } = useCodeTheme();
  const commenting = actions !== null;
  const wrap = useContext(WrapContext);
  const tooLarge = useContext(TooLargeContext);
  const patch = entry?.state === "ready" ? entry.file : null;
  const parsed = useMemo(() => (patch ? parsePatch(patch.patch) : null), [patch]);
  const selected = useMemo(() => (line ? { start: line, end: line } : null), [line]);
  const notes = useLineAnnotations({
    path: file.path,
    review,
    actions,
    head,
    shown: patch && parsed ? patchLinesOf(patch) : null,
  });
  const openComposer = notes.openComposer;
  const options = useMemo(
    () => ({
      disableFileHeader: true,
      diffStyle: "unified" as const,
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
    [mode, name, commenting, wrap, openComposer],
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
    return <PatchesProblem text={entry.message} onRetry={() => store.request(id)} />;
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

/** Where a card's viewed box writes; one stable function for every card. */
export type OnViewed = (file: ChangeFile, viewed: boolean) => void;

export const FileCard = memo(function FileCard({
  id: givenId,
  file,
  open,
  store,
  line,
  onToggle,
  eager,
  review,
  actions,
  head,
  note = null,
  viewed = null,
  onViewed,
}: {
  /** The card's key in the store, the column and `onToggle`; the path when omitted. */
  id?: string;
  file: ChangeFile;
  open: boolean;
  store: PatchStore;
  line: number | null;
  onToggle: (path: string) => void;
  review: FileReview | undefined;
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
  const [near, setNear] = useState(eager);
  const watchRef = useCallback(
    (element: HTMLElement | null) => column?.watch(id, element, setNear),
    [column, id],
  );
  useEffect(() => {
    if (open && near) store.request(id);
  }, [open, near, store, id]);
  const generated = startsCollapsed(file.path);
  const card =
    "min-w-0 overflow-hidden rounded-[8px] border border-solid border-border-hairline bg-background";
  // Far from the view a card is one box of its last height: a 300-file change stays a few thousand nodes.
  if (!near)
    return (
      <section
        ref={watchRef}
        data-testid="sc-file-card"
        data-path={file.path}
        data-open={open}
        aria-label={file.path}
        className={card}
        style={{ height: column?.heights.get(id) ?? farHeight(file, open) }}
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
      <div className="flex min-h-9 min-w-0 items-center bg-surface-recessed hover:bg-surface-raised">
        <button
          type="button"
          aria-expanded={open}
          title={file.path}
          onClick={() => onToggle(id)}
          // In a narrow column the note drops to its own line rather than truncating to a word.
          className="flex min-h-9 min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-x-2 border-0 bg-transparent ps-2 pe-3 text-start text-[12px] leading-4 @max-lg:gap-y-1 @max-lg:py-2"
        >
          <Chevron
            className={cx(
              "shrink-0 transition-transform duration-150 motion-reduce:transition-none",
              !open && "-rotate-90",
            )}
          />
          <FileStatus kind={file.kind} />
          {note ? (
            <>
              {/* The path keeps its width; the note takes what is left. */}
              <span className="flex max-w-full min-w-0 @max-lg:flex-1">
                <FileName path={file.path} />
              </span>
              <span
                className="min-w-0 flex-1 basis-0 truncate text-(--tertiary-foreground) @max-lg:order-last @max-lg:line-clamp-2 @max-lg:basis-full @max-lg:ps-10.5 @max-lg:whitespace-normal"
                data-testid="sc-file-note"
              >
                {note}
              </span>
            </>
          ) : (
            <FileName path={file.path} />
          )}
          {generated ? (
            <span className="shrink-0 text-[11px] text-(--tertiary-foreground)">Generated</span>
          ) : null}
          {file.binary ? (
            <span className="shrink-0 text-[11px] text-(--tertiary-foreground)">Binary</span>
          ) : (
            <span className="shrink-0 font-mono text-[11px] tabular-nums">
              <span className="text-success-foreground">+{file.additions}</span>{" "}
              <span className="text-destructive-text">−{file.deletions}</span>
            </span>
          )}
        </button>
        {viewed !== null && onViewed ? (
          <Checkbox
            checked={viewed}
            label={`Viewed ${file.path}`}
            testId="sc-viewed-check"
            // The label is the hit area: 44px under a finger, the box still 16px.
            className="pe-3 max-md:pointer-coarse:min-h-11 max-md:pointer-coarse:px-3.5"
            onChange={(next) => onViewed(file, next)}
          />
        ) : null}
      </div>
      {open ? (
        <PatchBody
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

/**
 * After a card is revealed, scroll its column to an item's annotation once
 * Pierre has drawn it: the card may still be a placeholder, its patch still
 * loading, or the line far down a long diff Pierre has not drawn yet, so
 * this jumps near the line's row first. Stops after about four seconds, or
 * when `live` says a newer reveal took over. Reads geometry only on the
 * reader's action.
 */
function chaseAnnotation(
  item: Spot,
  column: Column,
  scroller: RefObject<HTMLElement | null>,
  store: PatchStore,
  live: () => boolean,
): void {
  const file = item.anchor.path;
  let frames = 0;
  let estimated = false;
  const step = () => {
    if (!live() || ++frames > 240) return;
    const card = column.cards.get(file);
    const box = scroller.current;
    if (card && box) {
      const target = [...card.querySelectorAll("[data-sc-anchor]")].find(
        (element) => element.getAttribute("data-sc-anchor") === item.id,
      );
      // An annotation Pierre has not drawn into its slot has no box yet.
      if (target && target.getClientRects().length > 0) {
        const offset = target.getBoundingClientRect().top - box.getBoundingClientRect().top;
        box.scrollTo({ top: box.scrollTop + offset - Math.round(box.clientHeight / 4) });
        column.repin();
        return;
      }
      const patch = store.get(file);
      if (!estimated && patch?.state === "ready" && patch.file && item.anchor.line !== null) {
        estimated = true;
        const row = patchLinesOf(patch.file).rows.get(
          lineKey(annotationSide(item.anchor), item.anchor.line),
        );
        if (row !== undefined) {
          const top = card.getBoundingClientRect().top - box.getBoundingClientRect().top;
          box.scrollTo({ top: box.scrollTop + top + 36 + row * 20 - box.clientHeight / 3 });
          column.repin();
        }
      }
    }
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/** The Change's review by file, for the Files tab; none for a commit's files. */
export function useFileReviews(annotate: boolean, changeKey: ChangeKey, head: string) {
  const { stable } = useChangeReview(annotate ? changeKey : null);
  const writes = useReviewActions(changeKey);
  const [fileReviews] = useState(() => new FileReviewInterner());
  const byPath = useMemo(
    () => (annotate ? fileReviews.build(stable, head) : null),
    [annotate, fileReviews, stable, head],
  );
  return { byPath, actions: annotate ? writes : null, viewer: stable.viewer };
}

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
  const chase = useRef(0);
  useEffect(() => {
    if (!focus || !annotate || !files) return;
    return focus.attach((item) => {
      if (!files.some((entry) => entry.path === item.anchor.path)) return;
      pick(item.anchor.path);
      const token = ++chase.current;
      chaseAnnotation(item, column, scroller, store, () => token === chase.current);
    });
  }, [focus, annotate, files, pick, column, scroller, store]);
}

// ── Shared by the Files and Guided tabs ───────────────────────────────

/** Which cards are open, by path: lockfiles and generated files start collapsed. */
export function useOpenState() {
  const [openState, setOpenState] = useState<Readonly<Record<string, boolean>>>({});
  const toggle = useCallback(
    (file: string) =>
      setOpenState((state) => ({ ...state, [file]: !(state[file] ?? !startsCollapsed(file)) })),
    [],
  );
  const setOpen = useCallback(
    (file: string, open: boolean) =>
      setOpenState((state) => (state[file] === open ? state : { ...state, [file]: open })),
    [],
  );
  return { openState, toggle, setOpen };
}

export function isOpen(openState: Readonly<Record<string, boolean>>, path: string): boolean {
  return openState[path] ?? !startsCollapsed(path);
}

/**
 * Opens a file's card and scrolls the column to it: on a pick in the tree or
 * outline, and once for the file a link names when the files are known (and
 * again on back/forward). Returns the pick, which also tells the page.
 */
export function useRevealFile({
  column,
  scroller,
  setOpen,
  onCurrent,
  path,
  known,
  onPath,
}: {
  column: Column;
  scroller: RefObject<HTMLElement | null>;
  setOpen: (path: string, open: boolean) => void;
  onCurrent: (path: string) => void;
  path: string | null;
  known: boolean;
  onPath: (path: string) => void;
}): (path: string) => void {
  const reveal = useCallback(
    (file: string) => {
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
    [column, scroller, setOpen, onCurrent],
  );
  // A new request shows the path again, even one already revealed and since scrolled away from.
  const request = useContext(RevealRequestContext);
  const revealed = useRef<{ path: string; request: number } | null>(null);
  useEffect(() => {
    if (!known || !path) return;
    if (revealed.current?.path === path && revealed.current.request === request) return;
    revealed.current = { path, request };
    reveal(path);
  }, [known, path, request, reveal]);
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
 * Viewed marks at this head for the cards: `of(file)` is the box's state, or
 * null when the file's blob is unknown and it cannot be marked. Marking a file
 * viewed collapses its card. A null key draws no boxes (a commit's files).
 */
export function useViewed(
  key: ChangeKey | null,
  files: readonly ChangeFile[] | null,
  setOpen: (path: string, open: boolean) => void,
) {
  const { view } = useGuide(key);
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
  const of = useCallback(
    (file: ChangeFile) => (key === null || viewedBlob(file) === null ? null : set.has(file.path)),
    [key, set],
  );
  return { set, of, onViewed, view };
}

// ── The view ───────────────────────────────────────────────────────────

/**
 * The column Pierre virtualizes against. Its size and scroll come from the
 * virtualizer's own observers; nothing is measured on mount.
 */
export function DiffColumn({
  scroller,
  bar,
  children,
}: {
  scroller: RefObject<HTMLDivElement | null>;
  bar?: ReactNode;
  children: ReactNode;
}) {
  const [virtualizer] = useState(() => new Virtualizer());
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
  return (
    <VirtualizerContext.Provider value={virtualizer}>
      <ReviewScroller
        scroller={scroller}
        bar={bar}
        testId="sc-diff-column"
        className="min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain"
      >
        {children}
      </ReviewScroller>
    </VirtualizerContext.Provider>
  );
}

/** On a narrow page, with no tree: a menu of the files that scrolls to the one picked. */
function FileJump({
  files,
  current,
  onPick,
}: {
  files: readonly ChangeFile[];
  current: string | null;
  onPick: (path: string) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            size="sm"
            variant="outline"
            data-testid="sc-mobile-file-jump"
            className="max-w-full gap-2 text-xs font-medium"
          >
            <span className="truncate" title={current ? current : "Jump to file"}>
              {current ? current : "Jump to file"}
            </span>
            <span className="shrink-0 text-muted-foreground">({files.length})</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-80 w-80 overflow-y-auto">
          {files.map((file) => (
            <DropdownMenuItem
              key={file.path}
              onSelect={() => onPick(file.path)}
              className="flex items-center justify-between gap-2"
            >
              <span className="min-w-0 flex-1 truncate font-mono text-xs" title={file.path}>
                {file.path}
              </span>
              <FileStatus kind={file.kind} />
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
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
  /** Drawn above the cards, inside the scrolling column (the rail on a narrow page). */
  lead?: ReactNode;
  bar?: ReactNode;
  showTree: boolean;
}) {
  const query = useRpcQuery({
    contract: sourceControlContract,
    method: "changeFiles",
    input: { key: changeKey, revision },
  });
  const answer = query.data;
  const files = useMemo(() => (answer?.ok ? readingOrder(answer.files) : null), [answer]);
  const store = usePatchStore(changeKey, revision);
  const { openState, toggle, setOpen } = useOpenState();
  const [current, setCurrent] = useState<string | null>(path);
  const scroller = useRef<HTMLDivElement>(null);
  const column = useColumn(scroller, setCurrent);
  const pick = useRevealFile({
    column,
    scroller,
    setOpen,
    onCurrent: setCurrent,
    path,
    known: files !== null,
    onPath,
  });
  const viewed = useViewed(annotate ? changeKey : null, answer?.ok ? answer.files : null, setOpen);

  const { byPath, actions, viewer } = useFileReviews(annotate, changeKey, revision.head);
  // A rail row scrolls the diff to its item: the card first, then the item once its patch draws.
  useAttachReveal({ annotate, files, pick, column, scroller, store });

  let cards: ReactNode;
  if (answer === undefined)
    cards = query.error ? (
      <PatchesProblem text={query.error.message} onRetry={() => void query.refetch()} />
    ) : (
      <FileRowsSkeleton rows={6} label="Loading files…" />
    );
  else if (!answer.ok)
    cards = (
      <PatchesProblem text={describeProblem(answer.problem)} onRetry={() => void query.refetch()} />
    );
  else if (files!.length === 0)
    cards = (
      <EmptyState
        className="my-6"
        messageClassName="m-0"
        message="This change has no file changes."
      />
    );
  else
    cards = (
      <div className="flex min-w-0 flex-col gap-2">
        {files!.map((file, index) => (
          <FileCard
            key={file.path}
            eager={index < EAGER_CARDS}
            file={file}
            open={isOpen(openState, file.path)}
            store={store}
            line={file.path === path ? line : null}
            onToggle={toggle}
            review={byPath?.get(file.path)}
            actions={actions}
            head={revision.head}
            viewed={viewed.of(file)}
            onViewed={viewed.onViewed}
          />
        ))}
        {answer.more ? (
          <p className="m-0 text-[12px] leading-4 text-muted-foreground">
            More files than bb lists here. Open the pull request on GitHub for the rest.
          </p>
        ) : null}
      </div>
    );

  return (
    <ColumnContext.Provider value={column}>
      <div className="flex min-h-0 min-w-0 flex-1" data-testid="sc-files">
        {showTree ? (
          <aside
            aria-label={files ? plural(files.length, "file") : "Files"}
            className="flex w-68 shrink-0 flex-col overflow-y-auto overscroll-contain border-e border-solid border-border-hairline"
          >
            {files ? (
              <FileTree files={files} current={current} onSelect={pick} />
            ) : (
              <FileRowsSkeleton rows={8} label="Loading files…" />
            )}
          </aside>
        ) : null}
        <DiffColumn scroller={scroller} bar={bar}>
          <div className="flex min-w-0 flex-col gap-4 px-4 py-4 @3xl:px-6">
            {lead}
            {!showTree && files && files.length > 1 ? (
              <FileJump files={files} current={current} onPick={pick} />
            ) : null}
            <ViewerContext.Provider value={viewer}>{cards}</ViewerContext.Provider>
          </div>
        </DiffColumn>
      </div>
    </ColumnContext.Provider>
  );
}

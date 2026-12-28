/**
 * The Overview tab (boards A and E): bb's summary, the pull request's
 * description, then the Change's files in the guide's reading order, with the
 * order floating in the margin, each group's intro, a note per file and the
 * viewed boxes. It draws the derived order at once and lays the
 * guide over it when the read lands, through the Files tab's own column and
 * cards: one virtualized diff renderer for both tabs.
 *
 * Cards are keyed by path and are siblings of the group intros in one list,
 * so a regroup (the guide landing, a new head) moves them without
 * remounting: open and collapsed state, an open composer's text and focus
 * stay, and the file being read keeps its place in the column.
 */
import { experimental_useRpcQuery as useRpcQuery } from "@get-bb/plugin-sdk/app";
import {
  Component,
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { describeProblem, type Problem } from "../../core/change.ts";
import {
  groupByCategory,
  FILE_CATEGORY_LABEL,
  isReviewableFile,
} from "../../core/file-category.ts";
import {
  CHANGED_GROUP,
  ENDED_SILENT,
  GUIDE_RUNS_AT_ONCE,
  UNGUIDED_GROUP,
  resolveGuide,
  viewedAtHead,
  type Guide,
  type GuideView,
  type ResolvedFile,
  type ResolvedGuide,
} from "../../core/guide.ts";
import type { ChangeKey } from "../../core/ids.ts";
import type { ChangeFile, ReviewRevision } from "../../core/review.ts";
import { sourceControlContract } from "../../contract/rpc.ts";
import { FileRowsSkeleton, PatchesProblem } from "../file-cards.tsx";
import { Button } from "@bb-plugins/ui/button";
import { Card, CardContent, CardHeader } from "@bb-plugins/ui/card";
import { surface } from "@bb-plugins/ui/surface";
import { cx } from "../format.ts";
import { useGuide, useRewriteGuide, type GuideRead, type Rewrite } from "../guide-data.ts";
import { useChangeReview } from "../review-data.ts";
import { ViewerContext } from "../review-ui.tsx";
import {
  COARSE_TARGET_CLASS,
  INLINE_HIT_CLASS,
  REVIEW_TARGET,
  SECTION_LABEL_CLASS,
  TEXT_LINK,
} from "../ui.tsx";
import {
  FilteredOut,
  formatCompactLines,
  summarizeGroupFiles,
  useCategoryFilterState,
} from "./category-bar.tsx";
import { hasOpenComposer } from "./composer-drafts.ts";
import {
  ColumnContext,
  DiffColumn,
  EAGER_CARDS,
  FileCard,
  Reading,
  isOpen,
  useAttachReveal,
  useColumn,
  useFileReviews,
  useOpenState,
  useRevealFile,
  useViewed,
  type Column,
  type OpenDefaults,
} from "./files-view.tsx";
import { revisionId, usePatchStore } from "./patches.ts";
import { DescriptionSkeleton } from "./conversation-view.tsx";
import { FEWEST_STEPS, findingsByGroup, ReadingOrder } from "./reading-order.tsx";
import { ReviewBar } from "./review-bar.tsx";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { FieldError } from "@bb-plugins/ui/field";

// ── The order ──────────────────────────────────────────────────────────

const FILE_FIELDS = [
  "path",
  "kind",
  "previousPath",
  "additions",
  "deletions",
  "binary",
  "blob",
  "generated",
  "note",
] as const satisfies readonly (keyof ResolvedFile)[];

const sameFile = (a: ResolvedFile, b: ResolvedFile) =>
  FILE_FIELDS.every((field) => a[field] === b[field]);

/**
 * `resolveGuide` with each file's object kept while it is unchanged, so a
 * read that brings the same guide again (every viewed tick marks the tag
 * stale) redraws no card.
 */
class GuideInterner {
  private files = new Map<string, ResolvedFile>();

  resolve(guide: Guide | null, files: readonly ChangeFile[], head: string): ResolvedGuide {
    const next = resolveGuide(guide, files, head);
    const kept = new Map<string, ResolvedFile>();
    const groups = next.groups.map((group) => ({
      ...group,
      files: group.files.map((file) => {
        const old = this.files.get(file.path);
        const same = old && sameFile(old, file) ? old : file;
        kept.set(file.path, same);
        return same;
      }),
    }));
    this.files = kept;
    return { ...next, groups };
  }
}

type Row =
  | {
      kind: "group";
      id: string;
      index: number;
      title: string;
      intro: string | null;
      files: readonly ResolvedFile[];
    }
  | { kind: "file"; file: ResolvedFile; index: number };

/** Lines under the derived groups a guide adds, which have no intro of their own. */
const DERIVED_INTRO: Record<string, string> = {
  [CHANGED_GROUP]: "These files changed after bb wrote the guide.",
  [UNGUIDED_GROUP]: "The guide doesn't mention these files.",
};

function rowsOf(resolved: ResolvedGuide): Row[] {
  const rows: Row[] = [];
  let index = 0;
  resolved.groups.forEach((group, at) => {
    rows.push({
      kind: "group",
      id: group.id,
      index: at,
      title: group.title,
      intro: group.intro || DERIVED_INTRO[group.id] || null,
      files: group.files,
    });
    for (const file of group.files) rows.push({ kind: "file", file, index: index++ });
  });
  return rows;
}

const rowKey = (row: Row) => (row.kind === "group" ? `group:${row.id}` : row.file.path);

// ── Status ─────────────────────────────────────────────────────────────

function problemText(problem: Problem): string {
  return problem.kind === "failed" ? problem.detail : describeProblem(problem);
}

type Status = {
  text: string;
  action: "refetch" | "rewrite" | null;
  label: string;
  warning: boolean;
  /** Drawn as a callout with this heading instead of a one-line note. */
  title?: string;
  /** A callout whose run is under way: its button stays, disabled, with this label. */
  busy?: string;
  /** The text is the settled callout's, kept for its height: drawn dimmed and hidden from readers. */
  dim?: boolean;
  /** A note that stays on one line, ending in an ellipsis with the whole text as its title. */
  oneLine?: boolean;
};

const UNTIL = " Files are in path order until then.";
/** Why a run has no thread yet: the server's limit, which starts runs in the order they were asked for. */
const TURN = `bb writes ${GUIDE_RUNS_AT_ONCE} guides at a time, oldest first.`;

/**
 * A waiting run: behind others for a slot, or holding one while its thread
 * starts. A server that does not say which is taken to be queueing it.
 */
function waitingText(view: GuideView): string {
  const until = " Files stay in path order until it's written.";
  if (view.queued === false)
    return view.guide ? "Preparing to rewrite the guide…" : `Preparing the guide…${until}`;
  return view.guide
    ? `Waiting its turn to rewrite the guide: ${TURN}`
    : `Waiting its turn: ${TURN}${until}`;
}

/** One plain sentence on the guide's state, and the action that moves it on; null when all is well. */
function statusOf(
  view: GuideView | undefined,
  error: string | null,
  resolved: ResolvedGuide,
): Status | null {
  if (!view)
    return error
      ? {
          text: `Couldn't read the guide. ${error}`,
          action: "refetch",
          label: "Try again",
          warning: true,
        }
      : null;
  const why = view.problem ? ` ${problemText(view.problem)}` : "";
  switch (view.phase) {
    case "waiting":
      return {
        text: waitingText(view),
        action: null,
        label: "",
        warning: false,
        oneLine: true,
      };
    case "writing":
      // A rewrite keeps the guide it replaces on show until the new one lands.
      return {
        text: view.guide ? "bb is rewriting the guide." : `bb is writing the guide.${UNTIL}`,
        action: null,
        label: "",
        warning: false,
        oneLine: true,
      };
    case "failed":
      return {
        title: "bb couldn't write the guide",
        text: view.problem ? problemText(view.problem) : ENDED_SILENT,
        action: "rewrite",
        label: "Try again",
        warning: true,
      };
    case "none":
      return view.problem
        ? {
            // An unavailable guide's reason says itself why no agent writes one here.
            text:
              view.problem.kind === "unavailable"
                ? `${problemText(view.problem)} Files stay in path order.`
                : `bb can't write a guide for this change.${why} Files stay in path order.`,
            action: null,
            label: "",
            warning: false,
          }
        : null;
    case "done":
      return resolved.source === "carried"
        ? {
            title: "This guide is out of date",
            text: resolved.groups.some((group) => group.id === CHANGED_GROUP)
              ? "It was written for an earlier commit. Files changed since then are listed at the end, without notes."
              : "It was written for an earlier commit.",
            action: "rewrite",
            label: "Regenerate guide",
            warning: false,
          }
        : null;
  }
}

/**
 * A run that starts while a callout is on show, from Try again, Regenerate
 * guide or a new head, keeps that callout's frame, text and button label,
 * the text dimmed under a neutral title, so the page below does not jump
 * while it waits and writes.
 */
function framedRun(found: Status, phase: GuideView["phase"], rewriting: boolean, held: Held) {
  return {
    ...found,
    title: rewriting ? "Rewriting the guide" : "Writing the guide",
    text: held.text,
    label: held.label,
    busy: phase === "waiting" ? "Starting…" : "Writing…",
    dim: true,
  };
}

/** The settled callout's text and button label, which a run's callout keeps. */
type Held = { text: string; label: string };

/** What a Try again waits to see change: the run, its head and its failure. */
function readMark(view: GuideView | undefined): string {
  if (!view) return "unread";
  const why = view.problem ? problemText(view.problem) : "";
  return [view.phase, view.revision, view.threadId, why].join("\u0000");
}

function GuideStatus({
  read,
  resolved,
  rewrite,
}: {
  read: GuideRead;
  resolved: ResolvedGuide;
  rewrite: Rewrite;
}) {
  const phase = read.view?.phase;
  const running = phase === "waiting" || phase === "writing";
  const found = statusOf(read.view, read.error, resolved);
  // The callout a settled guide shows now; a run keeps the last one (adjusted while rendering).
  const [held, setHeld] = useState<Held | null>(null);
  const settled = found?.title ? found : null;
  if (!running && (held?.text !== settled?.text || held?.label !== settled?.label))
    setHeld(settled ? { text: settled.text, label: settled.label } : null);
  // A rewrite stays pending past its answer until the guide's read shows another run,
  // head or failure, or the first read after the answer settles, so the button never
  // flashes back in between and never sticks when the run fails before a read.
  const mark = readMark(read.view);
  const [asked, setAsked] = useState<{ id: number; mark: string } | null>(null);
  const asks = useRef(0);
  if (asked !== null && asked.mark !== mark) setAsked(null);
  if (!found) return null;
  const status =
    running && held !== null ? framedRun(found, phase, Boolean(read.view?.guide), held) : found;
  const pending = rewrite.pending || asked !== null;
  const { refetch } = read;
  const run =
    status.action === "refetch"
      ? () => void refetch()
      : () => {
          const id = ++asks.current;
          setAsked({ id, mark });
          const ask = async () => {
            try {
              if (await rewrite.rewrite()) await refetch();
            } finally {
              setAsked((now) => (now?.id === id ? null : now));
            }
          };
          void ask();
        };
  const shown = phase ?? "unread";
  return status.title ? (
    <GuideCallout
      status={status}
      title={status.title}
      phase={shown}
      rewrite={rewrite}
      pending={pending}
      onAct={run}
    />
  ) : (
    <GuideNote status={status} phase={shown} rewrite={rewrite} pending={pending} onAct={run} />
  );
}

type StatusProps = {
  status: Status;
  phase: string;
  rewrite: Rewrite;
  pending: boolean;
  onAct: () => void;
};

/** The labels a callout's button shows while its run starts and writes. */
const BUSY_LABELS = ["Starting…", "Writing…"] as const;

/** A run that failed or a guide gone stale: a framed note with its action beside or under it. */
function GuideCallout({
  status,
  title,
  phase,
  rewrite,
  pending,
  onAct,
}: StatusProps & { title: string }) {
  const label = status.busy ?? (pending ? "Starting…" : status.label);
  // Every label this callout can show: the button is as wide as the longest, so a label
  // never moves the layout.
  const labels = [...new Set([status.label, ...BUSY_LABELS, label])];
  return (
    <section
      aria-label={title}
      // Polite, and announces changes while it stays mounted (a failure after Try again or
      // Regenerate); a callout that first mounts with its text, as a page opening on a
      // failure or a run's first failure replacing the one-line note, is not announced.
      aria-live="polite"
      className={cx(
        surface.edge,
        "flex min-w-0 items-start gap-3 rounded-lg bg-surface-recessed p-3",
      )}
      data-testid="sc-guide-status"
      data-phase={phase}
    >
      {/* The dot sits on the title's line, however many lines the reason takes. */}
      <span className="flex h-5 shrink-0 items-center" aria-hidden>
        <span
          className={cx(
            "size-1.5 rounded-full",
            status.busy ? "bg-muted-foreground" : "bg-warning",
          )}
        />
      </span>
      {/* Text first; the button wraps under it when the text needs the width. */}
      <div className="flex min-w-0 grow flex-wrap items-start gap-x-3 gap-y-2">
        <div className="flex min-w-0 grow basis-80 flex-col gap-1">
          <h2 className="m-0 text-[13px] leading-5 font-medium text-foreground">{title}</h2>
          <p
            aria-hidden={status.dim}
            className={cx(
              "m-0 text-xs leading-4 [overflow-wrap:anywhere] text-muted-foreground",
              status.dim && "opacity-50",
            )}
          >
            {status.text}
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          className={cx("shrink-0", COARSE_TARGET_CLASS)}
          disabled={pending || status.busy !== undefined}
          data-testid="sc-guide-action"
          onClick={onAct}
        >
          {/* Every label in one cell, only the current one visible: the width of the longest.
              The shown label is the button's name, so the polite region announces its change. */}
          <span className="grid">
            {labels.map((each) => (
              <span
                key={each}
                aria-hidden={each !== label || undefined}
                className={cx("col-start-1 row-start-1", each !== label && "invisible")}
              >
                {each}
              </span>
            ))}
          </span>
        </Button>
        {rewrite.error ? (
          <FieldError className="min-w-0 basis-full">{rewrite.error}</FieldError>
        ) : null}
      </div>
    </section>
  );
}

/** One line on the run, with its action as a link. */
function GuideNote({ status, phase, rewrite, pending, onAct }: StatusProps) {
  return (
    <div
      aria-live="polite"
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1"
      data-testid="sc-guide-status"
      data-phase={phase}
    >
      <p
        title={status.oneLine ? status.text : undefined}
        className={cx(
          "m-0 min-w-0 text-xs leading-4",
          // A run's progress is a status line; a reason can carry a long checkout path with no
          // break opportunity, so it wraps anywhere.
          status.oneLine ? "truncate" : "[overflow-wrap:anywhere]",
          status.warning ? "text-warning" : "text-muted-foreground",
        )}
      >
        {status.text}
      </p>
      {status.action ? (
        <Button
          variant="link"
          size="sm"
          className={cx(TEXT_LINK, "relative font-medium text-foreground", INLINE_HIT_CLASS)}
          disabled={pending}
          data-testid="sc-guide-action"
          onClick={onAct}
        >
          {pending ? "Starting…" : status.label}
        </Button>
      ) : null}
      {rewrite.error ? <FieldError className="min-w-0">{rewrite.error}</FieldError> : null}
    </div>
  );
}

function Sparkle() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden className="shrink-0 text-primary">
      <path
        d="M6 1L7.2 4.8L11 6L7.2 7.2L6 11L4.8 7.2L1 6L4.8 4.8L6 1Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.1"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Keep the generated summary visually distinct from the author’s description. */
function SummaryCard({ summary }: { summary: string }) {
  return (
    // Card is a div: the section keeps the landmark.
    <section aria-label="Summary" data-testid="sc-guide-summary" className="max-w-3xl min-w-0">
      <Card size="xs">
        <CardHeader>
          <div className="flex items-center gap-2">
            <Sparkle />
            <h2 className={SECTION_LABEL_CLASS}>bb summary</h2>
          </div>
        </CardHeader>
        <CardContent>
          <p className="m-0 max-w-[76ch] text-[13px] leading-5 whitespace-pre-line text-foreground [overflow-wrap:anywhere]">
            {summary}
          </p>
        </CardContent>
      </Card>
    </section>
  );
}

// ── Group intros ───────────────────────────────────────────────────────

function BulkViewedButton({
  files,
  allViewed,
  compact,
  onMarkViewed,
}: {
  files: readonly ChangeFile[];
  allViewed: boolean;
  compact: boolean;
  onMarkViewed: (groupFiles: readonly ChangeFile[], nextViewed: boolean) => void;
}) {
  const label = allViewed ? (compact ? "Unmark" : "Unmark viewed") : "Mark viewed";
  return (
    <Button
      type="button"
      variant="link"
      size="sm"
      data-testid="sc-group-mark-viewed"
      onClick={() => onMarkViewed(files, !allViewed)}
      className={cx(TEXT_LINK, "whitespace-nowrap max-md:text-sm", REVIEW_TARGET)}
    >
      {label}
    </Button>
  );
}

/** "2 of 5 · title" and the intro (board A); larger, with "read this first", on a phone (board E). */
const GroupIntro = memo(function GroupIntro({
  id,
  index,
  total,
  title,
  intro,
  files,
  viewed,
  first,
  phone,
  register,
  onMarkViewed,
}: {
  id: string;
  index: number;
  total: number;
  title: string;
  intro: string | null;
  files: readonly ResolvedFile[];
  viewed: ReadonlySet<string>;
  /** The first group with files left to view. */
  first: boolean;
  phone: boolean;
  register: (id: string, element: HTMLElement | null) => void;
  onMarkViewed: (groupFiles: readonly ChangeFile[], nextViewed: boolean) => void;
}) {
  const ref = useCallback((element: HTMLElement | null) => register(id, element), [register, id]);
  const { additions, deletions, markable, allViewed } = summarizeGroupFiles(files, viewed);
  const bulkAction =
    markable > 1 ? (
      <BulkViewedButton
        files={files}
        allViewed={allViewed}
        compact={phone}
        onMarkViewed={onMarkViewed}
      />
    ) : null;
  const counter = total > 1 ? `${index + 1} of ${total}` : null;
  return (
    <header
      ref={ref}
      data-testid="sc-guide-group"
      data-group={id}
      className="mt-2 mb-1 flex min-w-0 flex-col gap-1 pt-1 first:mt-0"
    >
      {phone ? (
        <>
          {counter ? (
            <span className="text-xs leading-4 text-muted-foreground tabular-nums">
              {counter}
              {first ? " · read this first" : null}
            </span>
          ) : null}
          <div className="flex min-w-0 items-center justify-between gap-2">
            <h2
              title={title}
              className="m-0 min-w-0 truncate text-[17px] leading-6 font-semibold tracking-[-0.01em] text-foreground"
            >
              {title}
            </h2>
            {bulkAction}
          </div>
        </>
      ) : (
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 items-baseline gap-2">
            {counter ? (
              <span className="shrink-0 font-mono text-xs leading-6 text-(--tertiary-foreground)">
                {counter}
              </span>
            ) : null}
            <h2
              title={title}
              className="m-0 min-w-0 truncate text-[16px] leading-6 font-semibold text-foreground"
            >
              {title}
            </h2>
            <span className="shrink-0 font-mono text-[11px] whitespace-nowrap tabular-nums">
              <span className="text-success-foreground">+{formatCompactLines(additions)}</span>{" "}
              <span className="text-destructive-text">−{formatCompactLines(deletions)}</span>
            </span>
          </div>
          {bulkAction}
        </div>
      )}
      {intro ? (
        <p
          className={cx(
            "m-0 max-w-177 text-muted-foreground",
            phone ? "text-sm leading-5" : "text-[13px] leading-5",
          )}
        >
          {intro}
        </p>
      ) : null}
    </header>
  );
});

// ── Keeping the reader's place ─────────────────────────────────────────

type Place = {
  path: string | null;
  /** What is held is the text above the cards, not a card. */
  above: boolean;
  top: number | null;
  focus: { element: HTMLElement; start: number | null; end: number | null } | null;
};

function offsetIn(element: Element, box: Element): number {
  return element.getBoundingClientRect().top - box.getBoundingClientRect().top;
}

/** The focused control inside `box`, with its selection, to put back after a move. */
function focusIn(box: HTMLElement): Place["focus"] {
  const active = box.ownerDocument.activeElement;
  if (!(active instanceof HTMLElement) || active === box || !box.contains(active)) return null;
  return {
    element: active,
    start: "selectionStart" in active ? (active.selectionStart as number | null) : null,
    end: "selectionEnd" in active ? (active.selectionEnd as number | null) : null,
  };
}

/** Whether the cards, the last of `rest`, start under the top of `box`. */
function cardsBelow(rest: HTMLElement, box: HTMLElement): boolean {
  const cards = rest.lastElementChild;
  return cards !== null && offsetIn(cards, box) > 0;
}

/** The first card not scrolled past. */
function firstInView(cards: Column["cards"], box: HTMLElement) {
  const { top } = box.getBoundingClientRect();
  return [...cards].find(([, card]) => card.getBoundingClientRect().bottom > top);
}

type KeepProps = {
  order: string;
  summaryKey: string;
  /** The guide's first read has answered: a summary from here on arrives above text being read. */
  settled: boolean;
  /** Everything under the summary, the cards last. */
  rest: RefObject<HTMLElement | null>;
  reading: Reading;
  column: Column;
  scroller: RefObject<HTMLElement | null>;
  children: ReactNode;
};

/**
 * Around the cards: when their order changes, or when the summary mounts above
 * the page, what is being read stays where it was in the column, the
 * description or a file, and focus stays where it was. Geometry is read only
 * on a reorder or summary change, never on mount or scroll.
 */
class KeepReading extends Component<KeepProps> {
  override getSnapshotBeforeUpdate(previous: Readonly<KeepProps>): Place | null {
    const orderChanged = previous.order !== this.props.order;
    const summaryChanged = previous.summaryKey !== this.props.summaryKey;
    if (!orderChanged && !summaryChanged) return null;
    const box = this.props.scroller.current;
    if (!box) return null;
    const arrived = previous.settled && previous.summaryKey === "" && summaryChanged;
    const scrolled = box.scrollTop > 0;
    if (!orderChanged && !arrived && !scrolled) return null;
    const focus = focusIn(box);
    // Reading above the cards: that text holds its place, and the summary waits above it.
    const rest = this.props.rest.current;
    if (rest && (arrived || scrolled) && cardsBelow(rest, box))
      return { path: null, above: true, top: offsetIn(rest, box), focus };
    const reading = this.props.reading.get();
    const { cards: byPath } = this.props.column;
    const picked = byPath.get(reading ?? "");
    const inView = !picked && scrolled ? firstInView(byPath, box) : undefined;
    const [path, card] = inView ?? [reading, picked];
    return { path, above: false, top: card ? offsetIn(card, box) : null, focus };
  }

  override componentDidUpdate(previous: KeepProps, _state: unknown, place: Place | null): void {
    if (!place) return;
    // Still above the cards: no step of the new order is being read yet.
    if (place.above && previous.order && previous.order !== this.props.order)
      this.props.reading.set(null);
    const box = this.props.scroller.current;
    const rest = this.props.rest.current;
    const card = place.path ? this.props.column.cards.get(place.path) : undefined;
    const held = place.above ? rest : card;
    if (box && held && place.top !== null) {
      const moved = offsetIn(held, box) - place.top;
      if (moved !== 0) box.scrollTop += moved;
      // A page too short to scroll that far makes room, so the text still does not move.
      const short = offsetIn(held, box) - place.top;
      if (rest && short > 0) {
        rest.style.minHeight = `${rest.getBoundingClientRect().height + short}px`;
        box.scrollTop += short;
      }
    }
    const { focus } = place;
    if (focus && focus.element.isConnected && box?.ownerDocument.activeElement !== focus.element) {
      focus.element.focus({ preventScroll: true });
      if (focus.start !== null && "setSelectionRange" in focus.element)
        (focus.element as HTMLTextAreaElement).setSelectionRange(focus.start, focus.end);
    }
  }

  override render() {
    return this.props.children;
  }
}

// ── Progress ───────────────────────────────────────────────────────────

/**
 * "5 of 14 viewed" and its bar, for the tab row (board A); "5/14 viewed" and
 * a shorter bar in the phone header (board E). Reads what the tabs already read.
 */
function countViewed(files: readonly ChangeFile[], viewed: ReadonlySet<string>): number {
  let count = 0;
  for (const file of files) if (viewed.has(file.path)) count++;
  return count;
}

export const ViewedProgress = memo(function ViewedProgress({
  changeKey,
  revision,
  compact = false,
}: {
  changeKey: ChangeKey;
  revision: ReviewRevision;
  compact?: boolean;
}) {
  const query = useRpcQuery({
    contract: sourceControlContract,
    method: "changeFiles",
    input: { key: changeKey, revision },
  });
  const files = query.data?.ok ? query.data.files : null;
  const { view } = useGuide(changeKey);
  const marks = view?.viewed;
  const viewedSet = useMemo(
    () => (files && marks ? viewedAtHead(files, marks) : new Set<string>()),
    [files, marks],
  );
  // A viewed tick changes the marks, not the file classifications for this revision.
  const reviewable = useMemo(() => files?.filter(isReviewableFile) ?? NO_FILES, [files]);
  const reviewableTotal = reviewable.length;
  const totalCount = files?.length ?? 0;
  const hasFolded = reviewableTotal > 0 && reviewableTotal < totalCount;
  const groups = useMemo(
    () => (files && hasFolded ? groupByCategory(files) : []),
    [files, hasFolded],
  );
  if (!totalCount || !view) return null;
  const viewedTotal = viewedSet.size;
  const viewedReviewable = hasFolded ? countViewed(reviewable, viewedSet) : viewedTotal;
  const numerator = hasFolded ? viewedReviewable : viewedTotal;
  const denominator = hasFolded ? reviewableTotal : totalCount;
  const share = (numerator / denominator) * 100;
  const title = hasFolded
    ? groups
        .map(
          ({ category, files: group }) =>
            `${FILE_CATEGORY_LABEL[category]}: ${countViewed(group, viewedSet)}/${group.length}`,
        )
        .join(" · ")
    : undefined;
  return (
    <span
      className="flex shrink-0 items-center gap-2"
      data-testid="sc-viewed-progress"
      title={title}
    >
      <span className="text-xs leading-4 whitespace-nowrap text-muted-foreground tabular-nums">
        {compact ? (
          <>
            {numerator}/{denominator}
            <span className="@max-md:sr-only"> viewed</span>
          </>
        ) : hasFolded ? (
          <>
            {viewedReviewable} of {reviewableTotal} reviewable · {viewedTotal}/{totalCount} total
          </>
        ) : (
          <>
            {viewedTotal} of {totalCount} viewed
          </>
        )}
      </span>
      {/* The words say it; the bar only draws it. */}
      <span
        aria-hidden
        className={cx(
          "flex h-1 shrink-0 rounded-full bg-surface-raised",
          compact ? "hidden w-8 @lg:flex" : "w-16",
        )}
      >
        <span
          className={cx(
            "h-1 shrink-0 rounded-full",
            numerator === denominator ? "bg-success" : "bg-primary",
          )}
          style={{ width: `${share}%` }}
        />
      </span>
    </span>
  );
});

// ── The view ───────────────────────────────────────────────────────────

const NO_FILES: readonly ChangeFile[] = Object.freeze([]);

/** The reading order at this head, and the lookups the floating order, the bar and the cards share. */
function useGuideOrder(guide: Guide | null, files: readonly ChangeFile[] | null, head: string) {
  const [interner] = useState(() => new GuideInterner());
  const resolved = useMemo(
    () => interner.resolve(guide, files ?? NO_FILES, head),
    [interner, guide, files, head],
  );
  return useMemo(() => {
    const rows = rowsOf(resolved);
    const groupOf = new Map<string, string>();
    const place = new Map<string, number>();
    for (const group of resolved.groups)
      for (const file of group.files) {
        groupOf.set(file.path, group.id);
        place.set(file.path, place.size);
      }
    return {
      resolved,
      rows,
      order: rows.map(rowKey).join("\n"),
      groupOf,
      place,
      ordered: resolved.groups.flatMap((group) => group.files),
    };
  }, [resolved]);
}

/** The group intros by id, and a pick of a step that scrolls the column to one. */
function useGroupPick(
  resolved: ResolvedGuide,
  reading: Reading,
  scroller: RefObject<HTMLElement | null>,
  column: Column,
) {
  const intros = useRef(new Map<string, HTMLElement>());
  const register = useCallback((id: string, element: HTMLElement | null) => {
    if (element) intros.current.set(id, element);
    else intros.current.delete(id);
  }, []);
  const onPickGroup = useCallback(
    (id: string) => {
      const first = resolved.groups.find((group) => group.id === id)?.files[0];
      if (first) reading.set(first.path);
      // On the reader's action: scroll the column, never bb's page around it.
      const intro = intros.current.get(id);
      const box = scroller.current;
      if (!intro || !box) return;
      box.scrollTo({ top: box.scrollTop + offsetIn(intro, box) });
      column.pin(intro, box);
    },
    [resolved, reading, scroller, column],
  );
  return { register, onPickGroup };
}

type FilesAnswer = ReturnType<
  typeof useRpcQuery<typeof sourceControlContract, "changeFiles">
>["data"];

/** Before there are cards: loading, a failed read, or a change with no files. */
function FilesState({
  answer,
  error,
  retry,
}: {
  answer: FilesAnswer;
  error: string | null;
  retry: () => void;
}) {
  if (answer === undefined)
    return error ? (
      <PatchesProblem text={error} onRetry={retry} />
    ) : (
      <FileRowsSkeleton rows={6} label="Loading files…" />
    );
  if (!answer.ok) return <PatchesProblem text={describeProblem(answer.problem)} onRetry={retry} />;
  return (
    <EmptyState
      className="my-6"
      messageClassName="m-0"
      message="This change has no file changes."
    />
  );
}

function GuidedCards({
  changeKey,
  rows,
  resolved,
  openState,
  viewed,
  hasDraft,
  store,
  path,
  line,
  toggle,
  byPath,
  actions,
  head,
  firstUnread,
  phone,
  register,
  more,
}: {
  changeKey: ChangeKey;
  rows: readonly Row[];
  resolved: ResolvedGuide;
  openState: Readonly<Record<string, boolean>>;
  viewed: ReturnType<typeof useViewed>;
  hasDraft: (filePath: string) => boolean;
  store: ReturnType<typeof usePatchStore>;
  path: string | null;
  line: number | null;
  toggle: (path: string) => void;
  byPath: ReturnType<typeof useFileReviews>["byPath"];
  actions: ReturnType<typeof useFileReviews>["actions"];
  head: string;
  firstUnread: string | null;
  phone: boolean;
  register: (id: string, element: HTMLElement | null) => void;
  more: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="sc-guided-cards">
      {rows.map((row) =>
        row.kind === "group" ? (
          <GroupIntro
            key={rowKey(row)}
            id={row.id}
            index={row.index}
            total={resolved.groups.length}
            title={row.title}
            intro={row.intro}
            files={row.files}
            viewed={viewed.set}
            first={phone && row.id === firstUnread}
            phone={phone}
            register={register}
            onMarkViewed={viewed.onViewedGroup}
          />
        ) : (
          <FileCard
            key={row.file.path}
            changeKey={changeKey}
            eager={row.index < EAGER_CARDS}
            file={row.file}
            note={row.file.note}
            open={isOpen(
              openState,
              row.file,
              viewed.set.has(row.file.path),
              hasDraft(row.file.path),
            )}
            store={store}
            line={row.file.path === path ? line : null}
            onToggle={toggle}
            review={byPath?.get(row.file.path)}
            actions={actions}
            head={head}
            viewed={viewed.of(row.file)}
            onViewed={viewed.onViewed}
          />
        ),
      )}
      {more ? (
        <p className="m-0 text-xs leading-4 text-muted-foreground">
          More files than bb lists here. Open the pull request on GitHub for the rest.
        </p>
      ) : null}
    </div>
  );
}

function firstUnreadGroupId(resolved: ResolvedGuide, viewed: ReadonlySet<string>): string | null {
  return (
    resolved.groups.find((group) => group.files.some((file) => !viewed.has(file.path)))?.id ?? null
  );
}

function GuidedColumnBody({
  hasFiles,
  onReset,
  rows,
  order,
  resolved,
  reading,
  column,
  scroller,
  changeKey,
  openState,
  viewed,
  hasDraft,
  store,
  path,
  line,
  toggle,
  byPath,
  actions,
  head,
  firstUnread,
  phone,
  register,
  answer,
  error,
  onRetry,
  settled,
  rest,
}: {
  settled: boolean;
  rest: RefObject<HTMLElement | null>;
  hasFiles: boolean;
  onReset: () => void;
  rows: readonly Row[];
  order: string;
  resolved: ResolvedGuide;
  reading: Reading;
  column: Column;
  scroller: RefObject<HTMLDivElement | null>;
  changeKey: ChangeKey;
  openState: Readonly<Record<string, boolean>>;
  viewed: ReturnType<typeof useViewed>;
  hasDraft: (filePath: string) => boolean;
  store: ReturnType<typeof usePatchStore>;
  path: string | null;
  line: number | null;
  toggle: (path: string) => void;
  byPath: ReturnType<typeof useFileReviews>["byPath"];
  actions: ReturnType<typeof useFileReviews>["actions"];
  head: string;
  firstUnread: string | null;
  phone: boolean;
  register: (id: string, element: HTMLElement | null) => void;
  answer: FilesAnswer;
  error: string | null;
  onRetry: () => void;
}) {
  // Around every state: a summary can arrive while the files load or a filter hides them all.
  return (
    <KeepReading
      order={order}
      summaryKey={resolved.summary ?? ""}
      settled={settled}
      rest={rest}
      reading={reading}
      column={column}
      scroller={scroller}
    >
      {!hasFiles ? (
        <FilesState answer={answer} error={error} retry={onRetry} />
      ) : rows.length === 0 ? (
        <FilteredOut onReset={onReset} />
      ) : (
        // Intros and cards are siblings, so a regroup moves cards instead of remounting them.
        <GuidedCards
          changeKey={changeKey}
          rows={rows}
          resolved={resolved}
          openState={openState}
          viewed={viewed}
          hasDraft={hasDraft}
          store={store}
          path={path}
          line={line}
          toggle={toggle}
          byPath={byPath}
          actions={actions}
          head={head}
          firstUnread={firstUnread}
          phone={phone}
          register={register}
          more={Boolean(answer?.ok && answer.more)}
        />
      )}
    </KeepReading>
  );
}

export function GuidedView({
  changeKey,
  revision,
  path,
  line,
  onPath,
  description,
  phone,
  bar,
}: {
  changeKey: ChangeKey;
  revision: ReviewRevision;
  path: string | null;
  line: number | null;
  onPath: (path: string) => void;
  /** The pull request's description, under bb's summary. */
  description?: ReactNode;
  /** Board E: larger group intros and the review bar under the column. */
  phone: boolean;
  /** The send controls, for the phone's review bar. */
  bar?: ReactNode;
}) {
  const {
    data: answer,
    error: queryError,
    refetch,
  } = useRpcQuery({
    contract: sourceControlContract,
    method: "changeFiles",
    input: { key: changeKey, revision },
  });
  const files = answer?.ok ? answer.files : null;
  const defaultsRef = useRef<OpenDefaults>({});
  const { openState, toggle, setOpen, setManyOpen } = useOpenState(defaultsRef);
  const viewed = useViewed(changeKey, files, setOpen, setManyOpen);
  const {
    filters,
    fileByPath,
    visibleFiles: filteredFiles,
    ensureVisible,
  } = useCategoryFilterState(files, viewed.set);
  // The derived order draws as soon as the files are known; the guide never holds it back.
  const read = useGuide(changeKey);
  const { resolved, rows, order, groupOf, place, ordered } = useGuideOrder(
    read.view?.guide ?? null,
    filteredFiles,
    revision.head,
  );

  const store = usePatchStore(changeKey, revision);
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
    (filePath: string) => hasOpenComposer(changeKey, filePath),
    [changeKey],
  );
  useLayoutEffect(() => {
    defaultsRef.current = { viewed: viewed.set, hasDraft, fileByPath };
  });
  const { byPath, actions, viewer } = useFileReviews(true, changeKey, revision.head);
  useAttachReveal({ annotate: true, files, pick, column, scroller, store });
  const rewrite = useRewriteGuide(changeKey);

  const { stable } = useChangeReview(changeKey);
  const findings = useMemo(() => findingsByGroup(stable.items, groupOf), [stable.items, groupOf]);
  const { register, onPickGroup } = useGroupPick(resolved, reading, scroller, column);
  const firstUnread = useMemo(
    () => firstUnreadGroupId(resolved, viewed.set),
    [resolved, viewed.set],
  );

  const hasFiles = Boolean(files?.length);
  const showStatus = files?.length !== 0;
  // Until the guide's first read says whether there is a summary, nothing it would push down
  // is drawn: a description that arrives first would jump.
  const settled = read.view !== undefined || read.error !== null || !showStatus;
  const rest = useRef<HTMLDivElement>(null);
  const retry = useCallback(() => {
    void refetch();
  }, [refetch]);

  return (
    <ColumnContext.Provider value={column}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="sc-guided">
        <div className="@container/guide relative flex min-h-0 min-w-0 flex-1">
          {hasFiles ? (
            <ReadingOrder
              resolved={resolved}
              viewed={viewed.set}
              groupOf={groupOf}
              reading={reading}
              findings={findings}
              onPick={onPickGroup}
              phone={phone}
            />
          ) : null}
          <DiffColumn
            scroller={scroller}
            navigation={
              hasFiles
                ? {
                    files: ordered,
                    reading,
                    filters,
                    onPick: pick,
                    setOpen: setManyOpen,
                    guide: { groups: resolved.groups, onPick: onPickGroup },
                  }
                : null
            }
            bar={
              phone ? (
                <ReviewBar changeKey={changeKey} order={place}>
                  {bar}
                </ReviewBar>
              ) : null
            }
          >
            {/* The header's and the other tabs' side padding, at every width. Under a finger the
                margin fits the floating order's target, so it takes no press from the code; a
                phone has no room for that, and lists the steps in its toolbar's Find file. */}
            <div
              className={cx(
                "flex min-w-0 flex-col gap-3 p-3 @lg/diff:p-4 @3xl/diff:px-6",
                hasFiles &&
                  !phone &&
                  resolved.groups.length >= FEWEST_STEPS &&
                  "pointer-coarse:ps-11",
              )}
            >
              {resolved.summary ? <SummaryCard summary={resolved.summary} /> : null}
              <div ref={rest} className="flex min-w-0 flex-col gap-3">
                {settled || !description ? description : <DescriptionSkeleton />}
                {/* A change with no files has nothing to guide: its empty state stands alone. */}
                {showStatus ? (
                  <GuideStatus read={read} resolved={resolved} rewrite={rewrite} />
                ) : null}
                <ViewerContext.Provider value={viewer}>
                  <GuidedColumnBody
                    hasFiles={hasFiles}
                    onReset={filters.reset}
                    rows={rows}
                    order={order}
                    resolved={resolved}
                    reading={reading}
                    column={column}
                    scroller={scroller}
                    changeKey={changeKey}
                    openState={openState}
                    viewed={viewed}
                    hasDraft={hasDraft}
                    store={store}
                    path={path}
                    line={line}
                    toggle={toggle}
                    byPath={byPath}
                    actions={actions}
                    head={revision.head}
                    firstUnread={firstUnread}
                    phone={phone}
                    register={register}
                    answer={answer}
                    error={queryError?.message ?? null}
                    onRetry={retry}
                    settled={settled}
                    rest={rest}
                  />
                </ViewerContext.Provider>
              </div>
            </div>
          </DiffColumn>
        </div>
      </div>
    </ColumnContext.Provider>
  );
}

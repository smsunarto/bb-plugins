/**
 * The Overview tab (boards A and E): the pull request's description, then the
 * Change's files in the guide's reading order, with the outline, the summary,
 * each group's intro, a note per file
 * and the viewed boxes. It draws the derived order at once and lays the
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
  useSyncExternalStore,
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
import type { ReviewItem } from "../../core/items.ts";
import type { ChangeFile, ReviewRevision } from "../../core/review.ts";
import { sourceControlContract } from "../../contract/rpc.ts";
import { FileRowsSkeleton, FileStatus, PatchesProblem } from "../file-cards.tsx";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { Card, CardContent, CardHeader } from "@bb-plugins/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { surface } from "@bb-plugins/ui/surface";
import { cx, plural } from "../format.ts";
import { useGuide, useRewriteGuide, type GuideRead, type Rewrite } from "../guide-data.ts";
import { useChangeReview } from "../review-data.ts";
import { ViewerContext } from "../review-ui.tsx";
import {
  COARSE_TARGET_CLASS,
  Hint,
  INLINE_HIT_CLASS,
  SECTION_LABEL_CLASS,
  TEXT_LINK,
} from "../ui.tsx";
import {
  CategoryBar,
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
import { ReviewBar } from "./review-bar.tsx";
import { useListWindow } from "./use-window.ts";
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

/** "Summary · written by bb" (board A). */
function SummaryCard({ summary }: { summary: string }) {
  return (
    // Card is a div: the section keeps the landmark.
    <section aria-label="Summary" data-testid="sc-guide-summary" className="min-w-0">
      <Card size="xs">
        <CardHeader>
          <div className="flex items-center gap-2">
            <Sparkle />
            <h2 className={SECTION_LABEL_CLASS}>Summary · written by bb</h2>
          </div>
        </CardHeader>
        <CardContent>
          <p className="m-0 text-[13px] leading-5 whitespace-pre-line text-foreground">{summary}</p>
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
      className={cx(TEXT_LINK, "whitespace-nowrap", COARSE_TARGET_CLASS)}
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
      className="mt-2 mb-2 flex min-w-0 flex-col gap-2 pt-1 first:mt-0"
    >
      {phone ? (
        <>
          {counter ? (
            <span className="font-mono text-xs leading-4 text-(--tertiary-foreground)">
              {counter}
              {first ? " · read this first" : null}
            </span>
          ) : null}
          <div className="flex min-w-0 items-center justify-between gap-2">
            <h2 className="m-0 min-w-0 truncate text-[19px] leading-6 font-semibold tracking-[-0.01em] text-foreground">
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
            <h2 className="m-0 min-w-0 truncate text-[16px] leading-6 font-semibold text-foreground">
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
            phone ? "text-[15px] leading-6" : "text-[13px] leading-5",
          )}
        >
          {intro}
        </p>
      ) : null}
    </header>
  );
});

// ── Outline ────────────────────────────────────────────────────────────

type Findings = { count: number; top: number };

/** Open findings per group: how many, and the most urgent priority. */
function findingsByGroup(
  items: readonly ReviewItem[],
  groupOf: ReadonlyMap<string, string>,
): Map<string, Findings> {
  const out = new Map<string, Findings>();
  for (const item of items) {
    if (item.state !== "open" || item.priority === null) continue;
    const group = groupOf.get(item.anchor.path);
    if (!group) continue;
    const old = out.get(group);
    out.set(group, {
      count: (old?.count ?? 0) + 1,
      top: Math.min(old?.top ?? item.priority, item.priority),
    });
  }
  return out;
}

const DOT = ["bg-destructive", "bg-warning"] as const;

/** Every file row is `h-7`, so a long group windows without measuring. */
const FILE_ROW_HEIGHT = 28;

const OutlineFile = memo(function OutlineFile({
  file,
  current,
  viewed,
  onFile,
}: {
  file: ResolvedFile;
  current: boolean;
  viewed: boolean;
  onFile: (path: string) => void;
}) {
  const separator = file.path.lastIndexOf("/");
  return (
    <button
      type="button"
      title={file.path}
      aria-current={current ? "location" : undefined}
      data-testid="sc-outline-file"
      data-path={file.path}
      onClick={() => onFile(file.path)}
      className={cx(
        "flex h-7 w-full min-w-0 cursor-pointer items-center gap-1 rounded-md border-0 ps-8 pe-2 text-start text-xs leading-4 hover:bg-surface-raised",
        current ? "bg-border-hairline" : "bg-transparent",
        viewed ? "opacity-60" : undefined,
      )}
    >
      <FileStatus kind={file.kind} />
      {/* The name stays whole; its directory trails and truncates, so repeated names like `index.ts` stay apart. */}
      <span className="flex min-w-0 flex-1 items-baseline gap-1">
        <span
          className={cx(
            "max-w-full shrink-0 truncate",
            current ? "font-medium text-foreground" : "text-muted-foreground",
          )}
        >
          {file.path.slice(separator + 1)}
        </span>
        {separator > 0 ? (
          <span className="min-w-0 shrink truncate text-[11px] text-(--tertiary-foreground)">
            {file.path.slice(0, separator)}
          </span>
        ) : null}
      </span>
      {viewed ? <span className="sr-only">Viewed</span> : null}
    </button>
  );
});

/** An open group's files under its outline row; only the file being read in this group follows the scroll. */
const OutlineFiles = memo(function OutlineFiles({
  group,
  files,
  viewed,
  groupOf,
  reading,
  onFile,
}: {
  group: string;
  files: readonly ResolvedFile[];
  viewed: ReadonlySet<string>;
  groupOf: ReadonlyMap<string, string>;
  reading: Reading;
  onFile: (path: string) => void;
}) {
  const current = useSyncExternalStore(reading.subscribe, () => {
    const path = reading.get();
    return path !== null && groupOf.get(path) === group ? path : null;
  });
  const [list, setList] = useState<HTMLUListElement | null>(null);
  const sizeOf = useCallback(() => FILE_ROW_HEIGHT, []);
  const keyOf = useCallback((index: number) => files[index]!.path, [files]);
  // The derived "Files" group can hold every file of a large change; past 50 only those in view mount.
  const win = useListWindow({ count: files.length, sizeOf, keyOf, list });
  const row = (file: ResolvedFile) => (
    <OutlineFile
      file={file}
      current={file.path === current}
      viewed={viewed.has(file.path)}
      onFile={onFile}
    />
  );
  return (
    <ul
      ref={setList}
      aria-label="Files in this section"
      data-testid="sc-outline-files"
      className={cx("m-0 list-none p-0", win.items ? "relative" : "flex flex-col")}
      style={win.items ? { height: win.total } : undefined}
    >
      {win.items
        ? win.items.map((virtual) => (
            <li
              key={virtual.key as string}
              className="absolute inset-x-0 top-0"
              style={{ transform: `translateY(${virtual.start - win.margin}px)` }}
            >
              {row(files[virtual.index]!)}
            </li>
          ))
        : files.map((file) => <li key={file.path}>{row(file)}</li>)}
    </ul>
  );
});

const OutlineRow = memo(function OutlineRow({
  id,
  index,
  title,
  files,
  done,
  current,
  findings,
  expanded,
  onExpand,
  onCollapse,
  children,
}: {
  id: string;
  index: number;
  title: string;
  files: number;
  done: boolean;
  current: boolean;
  findings: Findings | undefined;
  expanded: boolean;
  onExpand: (id: string) => void;
  onCollapse: () => void;
  /** The group's files, while it is expanded. */
  children?: ReactNode;
}) {
  return (
    <li>
      <button
        type="button"
        aria-current={current ? "location" : undefined}
        aria-expanded={expanded}
        title={title}
        data-testid="sc-outline-row"
        data-group={id}
        onClick={() => (expanded ? onCollapse() : onExpand(id))}
        className={cx(
          "flex w-full min-w-0 cursor-pointer items-start gap-2 rounded-md border-0 p-2 text-start hover:bg-surface-raised",
          // Expanded, the current file under it carries the fill; two filled rows would merge.
          current && !expanded ? "bg-border-hairline" : "bg-transparent",
        )}
      >
        <span
          className={cx(
            "w-4 shrink-0 font-mono text-xs leading-5",
            done ? "text-success" : current ? "text-foreground" : "text-(--tertiary-foreground)",
          )}
        >
          {done ? "✓" : index + 1}
          {done ? <span className="sr-only">Viewed</span> : null}
        </span>
        <span
          className={cx(
            "min-w-0 flex-1 truncate text-[13px] leading-5",
            current
              ? "font-semibold text-foreground"
              : done
                ? "text-(--tertiary-foreground)"
                : "text-muted-foreground",
          )}
        >
          {title}
        </span>
        {findings ? (
          <Hint label={plural(findings.count, "finding")}>
            <span className="flex h-5 shrink-0 items-center gap-2">
              <span
                aria-hidden
                className={cx(
                  "size-1.5 shrink-0 rounded-full",
                  DOT[findings.top as 0 | 1] ?? "bg-(--tertiary-foreground)",
                )}
              />
              <span
                className={cx(
                  "text-xs leading-4",
                  current ? "text-muted-foreground" : "text-(--tertiary-foreground)",
                )}
              >
                {findings.count}
                <span className="sr-only"> findings</span>
              </span>
            </span>
          </Hint>
        ) : (
          <Badge variant="count">
            {files}
            <span className="sr-only"> files</span>
          </Badge>
        )}
      </button>
      {children}
    </li>
  );
});

/**
 * "Read in this order" (board A): one row per group; only the current group's
 * row follows the scroll. Pressing a row scrolls to the group and lists its
 * files under it, one group at a time; pressing it again folds them away
 * without moving the column.
 */
const Outline = memo(function Outline({
  resolved,
  viewed,
  groupOf,
  reading,
  findings,
  onPick,
  onFile,
}: {
  resolved: ResolvedGuide;
  viewed: ReadonlySet<string>;
  groupOf: ReadonlyMap<string, string>;
  reading: Reading;
  findings: ReadonlyMap<string, Findings>;
  onPick: (id: string) => void;
  onFile: (path: string) => void;
}) {
  const current = useSyncExternalStore(reading.subscribe, () => {
    const path = reading.get();
    return path === null ? null : (groupOf.get(path) ?? null);
  });
  const [open, setOpen] = useState<string | null>(null);
  // A regroup (the guide landing, a new head) can drop the open group; then none is open.
  const expanded = resolved.groups.find((group) => group.id === open) ?? null;
  const onExpand = useCallback(
    (id: string) => {
      setOpen(id);
      onPick(id);
    },
    [onPick],
  );
  const onCollapse = useCallback(() => setOpen(null), []);
  return (
    <nav
      aria-label="Read in this order"
      data-testid="sc-guide-outline"
      className="flex w-68 shrink-0 flex-col gap-1 overflow-y-auto overscroll-contain border-e border-solid border-border-hairline py-5 ps-8 pe-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      <h2 className={cx(SECTION_LABEL_CLASS, "px-2 pb-2")}>Read in this order</h2>
      <ol className="m-0 flex list-none flex-col gap-1 p-0">
        {resolved.groups.map((group, index) => (
          <OutlineRow
            key={group.id}
            id={group.id}
            index={index}
            title={group.title}
            files={group.files.length}
            done={group.files.every((file) => viewed.has(file.path))}
            current={group.id === current}
            findings={findings.get(group.id)}
            expanded={group === expanded}
            onExpand={onExpand}
            onCollapse={onCollapse}
          >
            {group === expanded ? (
              <OutlineFiles
                group={group.id}
                files={group.files}
                viewed={viewed}
                groupOf={groupOf}
                reading={reading}
                onFile={onFile}
              />
            ) : null}
          </OutlineRow>
        ))}
      </ol>
    </nav>
  );
});

/** Compact section & file jump menu when the left Outline is collapsed. */
const GuidedJump = memo(function GuidedJump({
  resolved,
  fileCount,
  viewed,
  reading,
  onPickGroup,
  onPickFile,
}: {
  resolved: ResolvedGuide;
  fileCount: number;
  viewed: ReadonlySet<string>;
  reading: Reading;
  onPickGroup: (id: string) => void;
  onPickFile: (path: string) => void;
}) {
  const current = useSyncExternalStore(reading.subscribe, reading.get, reading.get);
  const label = current ?? "Jump to section";
  return (
    <div className="flex items-center justify-between gap-2">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            size="sm"
            variant="outline"
            data-testid="sc-guide-jump"
            className="max-w-full gap-2 text-xs font-medium"
          >
            <span className="truncate" title={label}>
              {label}
            </span>
            <span className="shrink-0 text-muted-foreground">({fileCount})</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="max-h-80 w-80 overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {resolved.groups.flatMap((group, index) => [
            <DropdownMenuItem
              key={`group:${group.id}`}
              onSelect={() => onPickGroup(group.id)}
              className="flex items-center justify-between gap-2 font-medium"
            >
              <span className="min-w-0 flex-1 truncate text-xs" title={group.title}>
                {resolved.groups.length > 1 ? `${index + 1}. ` : ""}
                {group.title}
              </span>
              <span className="shrink-0 text-xs text-muted-foreground">{group.files.length}</span>
            </DropdownMenuItem>,
            ...group.files.map((file) => (
              <DropdownMenuItem
                key={`file:${file.path}`}
                onSelect={() => onPickFile(file.path)}
                className={cx(
                  "flex items-center justify-between gap-2 ps-6",
                  viewed.has(file.path) && "opacity-60",
                )}
              >
                <span className="min-w-0 flex-1 truncate font-mono text-xs" title={file.path}>
                  {file.path}
                </span>
                <FileStatus kind={file.kind} />
              </DropdownMenuItem>
            )),
          ])}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
});

// ── Keeping the reader's place ─────────────────────────────────────────

type Place = {
  path: string | null;
  top: number | null;
  focus: { element: HTMLElement; start: number | null; end: number | null } | null;
};

function offsetIn(element: Element, box: Element): number {
  return element.getBoundingClientRect().top - box.getBoundingClientRect().top;
}

/**
 * Around the cards: when their order changes, or when the summary mounts above
 * them while scrolled down, the file being read stays where it was in the
 * column and focus stays where it was. Geometry is read only on a reorder or
 * summary change, never on mount or scroll.
 */
class KeepReading extends Component<{
  order: string;
  summaryKey: string;
  reading: Reading;
  column: Column;
  scroller: RefObject<HTMLElement | null>;
  children: ReactNode;
}> {
  override getSnapshotBeforeUpdate(
    previous: Readonly<{ order: string; summaryKey: string }>,
  ): Place | null {
    const orderChanged = previous.order !== this.props.order;
    const summaryChanged = previous.summaryKey !== this.props.summaryKey;
    if (!orderChanged && !summaryChanged) return null;
    const box = this.props.scroller.current;
    if (!box) return null;
    if (!orderChanged && box.scrollTop <= 0) return null;
    const active = box.ownerDocument.activeElement;
    const focus =
      active instanceof HTMLElement && active !== box && box.contains(active)
        ? {
            element: active,
            start: "selectionStart" in active ? (active.selectionStart as number | null) : null,
            end: "selectionEnd" in active ? (active.selectionEnd as number | null) : null,
          }
        : null;
    let path = this.props.reading.get();
    let card = path ? this.props.column.cards.get(path) : undefined;
    if (!card && box.scrollTop > 0) {
      for (const [candidatePath, candidate] of this.props.column.cards) {
        const rect = candidate.getBoundingClientRect();
        const boxTop = box.getBoundingClientRect().top;
        if (rect.bottom > boxTop) {
          path = candidatePath;
          card = candidate;
          break;
        }
      }
    }
    return { path, top: card ? offsetIn(card, box) : null, focus };
  }

  override componentDidUpdate(_props: unknown, _state: unknown, place: Place | null): void {
    if (!place) return;
    const box = this.props.scroller.current;
    const card = place.path ? this.props.column.cards.get(place.path) : undefined;
    if (box && card && place.top !== null) {
      const moved = offsetIn(card, box) - place.top;
      if (moved !== 0) box.scrollTop += moved;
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
  const share = Math.round((numerator / denominator) * 100);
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
      <span className="text-xs leading-4 whitespace-nowrap text-(--tertiary-foreground) tabular-nums">
        {compact ? (
          <>
            {numerator}/{denominator}
            <span className="@max-sm:sr-only"> viewed</span>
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
        className={cx("flex h-1 shrink-0 rounded-full bg-surface-raised", compact ? "w-8" : "w-16")}
      >
        <span
          className={cx(
            "h-1 shrink-0 rounded-full",
            share === 100 ? "bg-success" : "bg-muted-foreground",
          )}
          style={{ width: `${share}%` }}
        />
      </span>
    </span>
  );
});

// ── The view ───────────────────────────────────────────────────────────

const NO_FILES: readonly ChangeFile[] = Object.freeze([]);

/** The reading order at this head, and the lookups the outline, the bar and the cards share. */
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

/** The group intros by id, and an outline pick that scrolls the column to one. */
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

function canShowJump(wide: boolean, files: readonly ChangeFile[] | null, groups: number): boolean {
  return !wide && files !== null && (groups > 1 || files.length > 1);
}

function GuidedColumnBody({
  hasFiles,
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
}: {
  hasFiles: boolean;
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
  if (!hasFiles) return <FilesState answer={answer} error={error} retry={onRetry} />;
  if (rows.length === 0) {
    return (
      <EmptyState
        className="my-6"
        messageClassName="m-0"
        message="All files in this change are hidden by the active filter."
      />
    );
  }
  return (
    <KeepReading
      order={order}
      summaryKey={resolved.summary ?? ""}
      reading={reading}
      column={column}
      scroller={scroller}
    >
      {/* Intros and cards are siblings, so a regroup moves cards instead of remounting them. */}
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
    </KeepReading>
  );
}

export function GuidedView({
  changeKey,
  revision,
  path,
  line,
  onPath,
  lead,
  description,
  wide,
  phone,
  bar,
}: {
  changeKey: ChangeKey;
  revision: ReviewRevision;
  path: string | null;
  line: number | null;
  onPath: (path: string) => void;
  /** Drawn above the guide, inside the scrolling column (the rail on a narrow page). */
  lead?: ReactNode;
  /** The pull request's description, first under the lead. */
  description?: ReactNode;
  /** Wide enough for the outline beside the column. */
  wide: boolean;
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
  const {
    category,
    setCategory,
    hideNoise,
    toggleNoise,
    fileByPath,
    visibleFiles: filteredFiles,
    ensureVisible,
  } = useCategoryFilterState(files);
  // The derived order draws as soon as the files are known; the guide never holds it back.
  const read = useGuide(changeKey);
  const { resolved, rows, order, groupOf, place, ordered } = useGuideOrder(
    read.view?.guide ?? null,
    filteredFiles,
    revision.head,
  );

  const store = usePatchStore(changeKey, revision);
  const defaultsRef = useRef<OpenDefaults>({});
  const { openState, toggle, setOpen, setManyOpen } = useOpenState(defaultsRef);
  const [reading] = useState(() => new Reading(path));
  const scroller = useRef<HTMLDivElement>(null);
  const column = useColumn(scroller, reading.set, revisionId(changeKey, revision));
  const reveal = useRevealFile({
    column,
    scroller,
    setOpen,
    onCurrent: reading.set,
    path,
    known: files !== null,
    onPath,
  });
  const pick = useCallback(
    (targetPath: string) => {
      ensureVisible(targetPath);
      reveal(targetPath);
    },
    [ensureVisible, reveal],
  );
  const viewed = useViewed(changeKey, files, setOpen, setManyOpen);
  const hasDraft = useCallback(
    (filePath: string) => hasOpenComposer(changeKey, filePath),
    [changeKey],
  );
  useLayoutEffect(() => {
    defaultsRef.current = { viewed: viewed.set, hasDraft, fileByPath };
  });
  const { byPath, actions, viewer } = useFileReviews(true, changeKey, revision.head);
  useAttachReveal({ annotate: true, files: files ? ordered : null, pick, column, scroller, store });
  const rewrite = useRewriteGuide(changeKey);

  const { stable } = useChangeReview(changeKey);
  const findings = useMemo(() => findingsByGroup(stable.items, groupOf), [stable.items, groupOf]);
  const { register, onPickGroup } = useGroupPick(resolved, reading, scroller, column);
  const firstUnread = useMemo(
    () => firstUnreadGroupId(resolved, viewed.set),
    [resolved, viewed.set],
  );

  const hasFiles = Boolean(files?.length);
  const showOutline = wide && files !== null;
  const showJump = canShowJump(wide, filteredFiles, resolved.groups.length);
  const showStatus = files?.length !== 0;
  const retry = useCallback(() => {
    void refetch();
  }, [refetch]);

  return (
    <ColumnContext.Provider value={column}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="sc-guided">
        <div className="flex min-h-0 min-w-0 flex-1">
          {showOutline ? (
            <Outline
              resolved={resolved}
              viewed={viewed.set}
              groupOf={groupOf}
              reading={reading}
              findings={findings}
              onPick={onPickGroup}
              onFile={pick}
            />
          ) : null}
          <DiffColumn
            scroller={scroller}
            bar={
              phone ? (
                <ReviewBar changeKey={changeKey} order={place}>
                  {bar}
                </ReviewBar>
              ) : null
            }
          >
            {/* The Files, Commits and Conversation tabs' padding, at every width. */}
            <div className="flex min-w-0 flex-col gap-4 px-4 py-4 @3xl:px-6">
              {lead}
              {description}
              {/* A change with no files has nothing to guide: its empty state stands alone. */}
              {showStatus ? (
                <GuideStatus read={read} resolved={resolved} rewrite={rewrite} />
              ) : null}
              {resolved.summary ? <SummaryCard summary={resolved.summary} /> : null}
              {hasFiles ? (
                <CategoryBar
                  files={files!}
                  category={category}
                  hideNoise={hideNoise}
                  onCategory={setCategory}
                  onToggleNoise={toggleNoise}
                />
              ) : null}
              {showJump && filteredFiles ? (
                <GuidedJump
                  resolved={resolved}
                  fileCount={filteredFiles.length}
                  viewed={viewed.set}
                  reading={reading}
                  onPickGroup={onPickGroup}
                  onPickFile={pick}
                />
              ) : null}
              <ViewerContext.Provider value={viewer}>
                <GuidedColumnBody
                  hasFiles={hasFiles}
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
                />
              </ViewerContext.Provider>
            </div>
          </DiffColumn>
        </div>
      </div>
    </ColumnContext.Provider>
  );
}

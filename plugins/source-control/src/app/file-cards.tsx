/**
 * Changed-file rows and the diff under an opened one. Ported from
 * `plugins/gitbutler/src/app/file-list.tsx` (rows, change-kind glyphs, the
 * directory-then-name path) and `file-cards.tsx` (the Pierre diff card).
 * Rows open in place, one at a time per list; a diff is parsed only once
 * its row is open.
 */
import {
  experimental_useCodeTheme as useCodeTheme,
  experimental_useRpcQuery as useRpcQuery,
  experimental_useTabVisible as useTabVisible,
} from "@get-bb/plugin-sdk/app";
import { SVGSpriteSheet, getSingularPatch } from "@pierre/diffs";
import { FileDiff } from "@pierre/diffs/react";
import { memo, useMemo, useRef, type ReactNode } from "react";
import {
  describeProblem,
  type FileChange,
  type FilePatch,
  type PatchSource,
} from "../core/change.ts";
import { sourceControlContract } from "../contract/rpc.ts";
// workaround:source-control/shadow-code-sidebar-swipe begin
import { guardCodeSwipe } from "./code-swipe.ts";
// workaround:source-control/shadow-code-sidebar-swipe end
import { cx } from "./format.ts";
import { answerOf } from "./ui.tsx";
import { CompactButton } from "@bb-plugins/ui/button";
import { DIFF_WRAP, useWidth } from "./page/hooks.ts";
import { CopyValue } from "./copy-value.tsx";
import { Chevron } from "./page/icons.tsx";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";

type ChangeKind = FileChange["kind"];

/*
 * Pierre's change-kind artwork, the same sprite `plugins/monokai` puts on bb's
 * diff headers, so a file reads the same here and in the diff it opens to.
 */
const FILE_LOOK: Readonly<Record<ChangeKind, { label: string; tone: string; symbol: string }>> = {
  added: { label: "Added", tone: "text-success", symbol: "added" },
  modified: { label: "Modified", tone: "text-warning", symbol: "modified" },
  deleted: { label: "Deleted", tone: "text-destructive", symbol: "deleted" },
  renamed: { label: "Renamed", tone: "text-(--pr-merged)", symbol: "moved" },
  copied: { label: "Copied", tone: "text-(--pr-merged)", symbol: "moved" },
};

/** Each symbol's path data, read once from the sprite. */
const SPRITE_PATHS: ReadonlyMap<string, readonly string[]> = new Map(
  [
    ...SVGSpriteSheet.matchAll(
      /<symbol id="diffs-icon-symbol-([\w-]+)"[^>]*>([\s\S]*?)<\/symbol>/g,
    ),
  ].map(([, name, body]) => [name!, [...body!.matchAll(/ d="([^"]+)"/g)].map(([, d]) => d!)]),
);

export function FileStatus({ kind }: { kind: ChangeKind }) {
  const look = FILE_LOOK[kind];
  return (
    <>
      <svg
        viewBox="0 0 16 16"
        className={cx("size-3.5 shrink-0", look.tone)}
        fill="currentColor"
        aria-hidden
      >
        {SPRITE_PATHS.get(look.symbol)?.map((d) => (
          <path key={d} d={d} />
        ))}
      </svg>
      <span className="sr-only">{look.label}</span>
    </>
  );
}

/** The directory first and dimmed, then the name, as GitButler's `FileName` lays out a path. */
export function FileName({ path }: { path: string }) {
  const separator = path.lastIndexOf("/");
  return (
    <span className="flex min-w-0 flex-1 items-baseline" title={path}>
      {/*
       * The directory gives way before the filename does. No `direction: rtl`:
       * it reorders leading punctuation, so `.bb/` renders as `bb./`.
       */}
      {separator > 0 ? (
        <span className="min-w-0 shrink truncate text-muted-foreground">
          {path.slice(0, separator)}/
        </span>
      ) : null}
      <span className="max-w-full shrink-0 truncate font-semibold text-foreground">
        {path.slice(separator + 1)}
      </span>
    </span>
  );
}

/** One file. Memoized on its change object, so opening one row redraws only two. */
const FileRow = memo(function FileRow({
  change,
  open,
  first,
  onToggle,
}: {
  change: FileChange;
  open: boolean;
  first: boolean;
  onToggle: (path: string) => void;
}) {
  return (
    <div
      className={cx(
        "group/file flex min-w-0 items-center gap-1 pe-1.5 hover:bg-state-hover",
        !first && "border-t border-border-hairline",
        open && "bg-surface-raised",
      )}
    >
      <button
        type="button"
        title={change.path}
        aria-expanded={open}
        className="flex h-9 min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent ps-3 text-start text-[13px] leading-4 focus-visible:-outline-offset-2 max-md:h-11 pointer-coarse:h-11"
        onClick={() => onToggle(change.path)}
      >
        <Chevron
          className={cx(
            "shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
            !open && "-rotate-90",
          )}
        />
        <FileStatus kind={change.kind} />
        <FileName path={change.path} />
      </button>
      <CopyValue
        value={change.path}
        kind="file path"
        className="pointer-fine:opacity-0 pointer-fine:group-hover/file:opacity-100 pointer-fine:focus-visible:opacity-100"
      />
    </div>
  );
});

/**
 * A list of changed files; `diff` is drawn under the open one. `more` counts
 * files the read left out.
 */
export function FileRows({
  changes,
  expanded,
  onToggle,
  diff,
  more = 0,
}: {
  changes: readonly FileChange[];
  expanded: string | null;
  onToggle: (path: string) => void;
  diff: ReactNode;
  more?: number;
}) {
  return (
    <ul className="m-0 flex list-none flex-col p-0" aria-label="Changed files">
      {changes.map((change, index) => (
        <li key={change.path} className="min-w-0">
          <FileRow
            change={change}
            open={expanded === change.path}
            first={index === 0}
            onToggle={onToggle}
          />
          {expanded === change.path ? diff : null}
        </li>
      ))}
      {more > 0 ? (
        <li className="border-t border-border-hairline ps-3 pe-3 py-2 text-xs leading-4 text-muted-foreground">
          {more} more {more === 1 ? "file" : "files"} not listed
        </li>
      ) : null}
    </ul>
  );
}

type Parsed = ReturnType<typeof getSingularPatch>;

const PARSE_CACHE_LIMIT = 256;
const parseCache = new Map<string, Parsed | null>();

/**
 * Fast, deterministic 128-bit fingerprint of a patch body (4 independent
 * 32-bit lanes in one pass, zero intermediate allocations). Keeps Pierre's
 * cacheKey and React fiber keys short instead of pinning megabyte strings.
 */
export function patchFingerprint(patch: string): string {
  let h1 = 0x811c9dc5 | 0;
  let h2 = 0x9e3779b1 | 0;
  let h3 = 0x85ebca77 | 0;
  let h4 = 0xc2b2ae3d | 0;
  const len = patch.length;
  for (let i = 0; i < len; i++) {
    const c = patch.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x27d4eb2d);
    h2 = (h2 << 13) | (h2 >>> 19);
    h3 = Math.imul(h3 ^ (c + i), 0x165667b1);
    h3 = (h3 << 15) | (h3 >>> 17);
    h4 = Math.imul(h4 ^ (c ^ (i >>> 3)), 0x85ebca6b);
    h4 = (h4 << 11) | (h4 >>> 21);
  }
  h1 ^= h1 >>> 16;
  h1 = Math.imul(h1, 0x85ebca6b);
  h1 ^= h1 >>> 13;
  h2 ^= h2 >>> 16;
  h2 = Math.imul(h2, 0xc2b2ae35);
  h2 ^= h2 >>> 13;
  h3 ^= h3 >>> 15;
  h3 = Math.imul(h3, 0x27d4eb2d);
  h3 ^= h3 >>> 16;
  h4 ^= h4 >>> 15;
  h4 = Math.imul(h4, 0x165667b1);
  h4 ^= h4 >>> 16;
  return `source-control:${len}:${(h1 >>> 0).toString(16).padStart(8, "0")}:${(h2 >>> 0).toString(16).padStart(8, "0")}:${(h3 >>> 0).toString(16).padStart(8, "0")}:${(h4 >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * Parses a single-file patch with Pierre and caches the result in a bounded
 * LRU keyed by its 128-bit fingerprint, so `undrawableFile()` and `FileCard`
 * share one parse and Pierre's worker cache never pins raw megabyte patch keys.
 */
export function parsePatch(patch: string): Parsed | null {
  if (patch === "") return null;
  const cacheKey = patchFingerprint(patch);
  if (parseCache.has(cacheKey)) {
    const hit = parseCache.get(cacheKey)!;
    parseCache.delete(cacheKey);
    parseCache.set(cacheKey, hit);
    return hit;
  }
  let parsed: Parsed | null;
  try {
    parsed = { ...getSingularPatch(patch), cacheKey };
  } catch {
    parsed = null;
  }
  parseCache.set(cacheKey, parsed);
  if (parseCache.size > PARSE_CACHE_LIMIT) {
    const oldest = parseCache.keys().next().value;
    if (oldest !== undefined) parseCache.delete(oldest);
  }
  return parsed;
}

/** A diff too large to show, cut short or left out. */
function tooLarge(partial: boolean): string {
  return partial
    ? "This diff is too large to show in full. Open the file in your editor to read the rest."
    : "This diff is too large to show. Open the file in your editor to read it.";
}

/**
 * One file's diff under its row: Pierre's body without its own header, since
 * the row is the header. Unified, because a thread panel is a column.
 */
export const FileDiffCard = memo(function FileDiffCard({ file }: { file: FilePatch }) {
  const { mode, name } = useCodeTheme();
  const container = useRef<HTMLDivElement>(null);
  const compact = useWidth(container) < DIFF_WRAP;
  const parsed = useMemo(() => parsePatch(file.patch), [file.patch]);
  const options = useMemo(
    () => ({
      collapsed: false,
      disableFileHeader: true,
      diffStyle: "unified" as const,
      stickyHeader: false,
      theme: name,
      themeType: mode,
      overflow: compact ? ("wrap" as const) : ("scroll" as const),
    }),
    [mode, name, compact],
  );
  if (!parsed) {
    return (
      <p className="m-0 border-t border-border-hairline bg-surface-recessed px-3 py-2 text-[11px] leading-4 text-muted-foreground">
        {file.truncated
          ? tooLarge(false)
          : file.kind === "renamed" && file.previousPath
            ? `Renamed from ${file.previousPath}.`
            : "No text to show. The file is binary or its contents did not change."}
      </p>
    );
  }
  return (
    <div
      // workaround:source-control/shadow-code-sidebar-swipe begin
      ref={guardCodeSwipe}
      // workaround:source-control/shadow-code-sidebar-swipe end
      className="min-w-0 border-t border-border-hairline [--diffs-font-family:var(--font-mono,ui-monospace,monospace)] [--diffs-font-size:12px] [--diffs-line-height:20px]"
    >
      {file.truncated ? (
        <p className="m-0 border-b border-border-hairline px-3 py-1 text-[11px] leading-4 text-warning">
          {tooLarge(true)}
        </p>
      ) : null}
      <div ref={container} className="min-w-0">
        <FileDiff key={parsed.cacheKey} fileDiff={parsed} options={options} />
      </div>
    </div>
  );
});

/**
 * The patches of a commit or of the uncommitted work, read only while the tab
 * is visible. A commit's never change; uncommitted ones refresh with the thread.
 */
export function usePatches(threadId: string, source: PatchSource) {
  const visible = useTabVisible();
  return useRpcQuery({
    contract: sourceControlContract,
    method: "patches",
    input: { threadId, source },
    enabled: visible,
  });
}

/** File rows standing in while a list loads, at the rows' own height. */
export function FileRowsSkeleton({ rows = 3, label }: { rows?: number; label: string }) {
  return (
    <div aria-busy="true" aria-label={label} className="flex flex-col">
      {Array.from({ length: rows }, (_, index) => (
        <div
          key={index}
          className="flex h-8 items-center gap-2 ps-3 pe-3 max-md:pointer-coarse:h-11"
        >
          <Skeleton className={cx("h-3", ["w-3/4", "w-1/2", "w-2/3"][index % 3]!)} />
          <Skeleton className="ms-auto size-3.5" />
        </div>
      ))}
    </div>
  );
}

/** What a patches read that did not succeed says, with a way to read again. */
export function PatchesProblem({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <Alert variant="destructive" className="m-2 flex w-auto flex-wrap items-center gap-2">
      <AlertDescription className="min-w-0 grow basis-40">{text}</AlertDescription>
      <CompactButton size="sm" variant="ghost" onClick={onRetry}>
        Try again
      </CompactButton>
    </Alert>
  );
}

const UNCOMMITTED: PatchSource = Object.freeze({ kind: "uncommitted" });

/** One file's diff from the uncommitted work, read when its row opens. */
export function UncommittedDiff({ threadId, path }: { threadId: string; path: string }) {
  const read = usePatches(threadId, UNCOMMITTED);
  const answer = answerOf(read);
  const file = answer?.ok ? answer.value.files.find((entry) => entry.path === path) : undefined;
  // One answer holds every file: one read before this file changed does not have it yet.
  if (answer === undefined || (answer.ok && !file && read.isFetching)) {
    if (read.error && !read.isFetching)
      return <PatchesProblem text={read.error.message} onRetry={() => void read.refetch()} />;
    return <FileRowsSkeleton rows={2} label="Loading the diff…" />;
  }
  if (!answer.ok)
    return (
      <PatchesProblem text={describeProblem(answer.problem)} onRetry={() => void read.refetch()} />
    );
  if (!file)
    return (
      <p className="m-0 border-t border-border-hairline px-3 py-2 text-[11px] leading-4 text-muted-foreground">
        This file has no uncommitted change now. It was committed or discarded.
      </p>
    );
  return <FileDiffCard file={file} />;
}

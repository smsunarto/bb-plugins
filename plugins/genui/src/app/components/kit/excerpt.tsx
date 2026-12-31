// Lines of a file in a report, with the ones it is about marked.
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { cn } from "@bb-plugins/ui/utils";
import { useContext, useEffect, useState, type ReactNode } from "react";
import { workspacePath } from "../../../core/components/project/test-results";
import { useUiRuntime, type TextFile, type UiRuntime } from "../../block/runtime";
import { formatNumber } from "../../block/values";
import { OpenFileButton, ReportPathsContext, ShownPath, useShownPath, waitsForRoot } from "./paths";

/**
 * Paths to try for a reported path, in order: as given, inside the checkout,
 * and for module paths (Go's `github.com/org/repo/pkg/a.go`) the same path
 * without its first one to three segments.
 */
function readCandidates(path: string, root: string | null): string[] {
  const candidates = [path];
  const relative = workspacePath(path, root);
  if (relative !== null) candidates.push(relative);
  const parts = path.split("/");
  if (!path.startsWith("/") && parts.length > 2 && parts[0]!.includes(".")) {
    for (let drop = 1; drop <= 3 && parts.length - drop >= 1; drop++)
      candidates.push(parts.slice(drop).join("/"));
  }
  return [...new Set(candidates)];
}

/** Files already read, per surface (its readText), so a remounted row shows its code at once. */
const READ = new WeakMap<object, Map<string, TextFile>>();

/** The first of a report path's candidates that can be read. */
async function readReportFile(
  readText: NonNullable<UiRuntime["readText"]>,
  path: string,
  root: string | null,
): Promise<TextFile> {
  let file: TextFile = { ok: false, error: "file not found" };
  for (const candidate of readCandidates(path, root)) {
    file = await readText(candidate);
    if (file.ok) break;
  }
  return file;
}

/** The text of a file a report names: null while it loads. */
export function useFileText(path: string | null): TextFile | null {
  const { readText } = useUiRuntime();
  const paths = useContext(ReportPathsContext);
  const { root } = paths;
  const key = path === null ? null : `${root ?? ""}\n${path}`;
  const cached = key === null || readText === null ? undefined : READ.get(readText)?.get(key);
  const [read, setRead] = useState<{ readonly key: string; readonly file: TextFile } | null>(null);
  const wanted = cached === undefined && path !== null && !waitsForRoot(path, paths);
  useEffect(() => {
    if (!wanted || readText === null) return;
    let live = true;
    void readReportFile(readText, path!, root).then((file) => {
      if (file.ok) {
        let cache = READ.get(readText);
        if (cache === undefined) READ.set(readText, (cache = new Map()));
        cache.set(key!, file);
      }
      if (live) setRead({ key: key!, file });
    });
    return () => {
      live = false;
    };
  }, [wanted, readText, path, root, key]);
  if (path === null) return null;
  if (cached !== undefined) return cached;
  if (wanted && readText === null) return { ok: false, error: "files can't be read here" };
  return read?.key === key ? read.file : null;
}

/** Lines shown above and below what an excerpt marks. */
const CONTEXT_LINES = 3;

/** Lines an excerpt shows at most; a longer range shows its start and says how much more there is. */
const MAX_EXCERPT_LINES = 40;

export type MarkTone = "bad" | "warn" | "info";

/** The wash over a marked line; the sticky gutter lays it over the background so code scrolling under it stays hidden. */
const MARK_TINT: Record<MarkTone, string> = {
  bad: "color-mix(in oklch, var(--destructive) 9%, transparent)",
  warn: "color-mix(in oklch, var(--warning) 14%, transparent)",
  info: "color-mix(in oklch, var(--color-timeline-accent, var(--primary)) 10%, transparent)",
};

const MARK_GUTTER: Record<MarkTone, string> = {
  bad: "border-destructive text-destructive",
  warn: "border-warning text-warning-text",
  info: "border-[var(--color-timeline-accent,var(--primary))] text-foreground",
};

const MARK_UNDERLINE: Record<MarkTone, string> = {
  bad: "decoration-destructive",
  warn: "decoration-warning",
  info: "decoration-[var(--color-timeline-accent,var(--primary))]",
};

/** The span a column marks on its line: to `endColumn`, else the word (or one character) at `column`. */
function columnSpan(
  text: string,
  column: number,
  endColumn: number | null,
): [number, number] | null {
  const start = Math.min(column - 1, text.length);
  if (start < 0) return null;
  if (endColumn !== null && endColumn > column)
    return [start, Math.min(endColumn - 1, text.length)];
  const word = /^[\w$]+/.exec(text.slice(start));
  const end = word !== null ? start + word[0].length : Math.min(start + 1, text.length);
  return end > start ? [start, end] : null;
}

export interface ExcerptMark {
  /** First and last line marked (1-based, inclusive). */
  readonly start: number;
  readonly end: number;
  /** A column on `start` to underline (a finding's), with its end on the same line when known. */
  readonly column?: { readonly start: number; readonly end: number | null } | null;
}

function Placeholder({ rows, label }: { rows: number; label: string }) {
  return (
    <output aria-label={label} className="flex flex-col gap-2 px-3 py-3">
      {Array.from({ length: rows }, (_, index) => (
        <Skeleton
          key={index}
          className="h-3 rounded-sm"
          style={{ width: `${[62, 80, 45, 70, 54][index % 5]}%` }}
        />
      ))}
    </output>
  );
}

/**
 * The lines of `path` around `mark`, numbered as in the file, the marked
 * lines tinted with a bar in the gutter and the marked column underlined.
 * The file is read through `runtime.readText`; while it loads the excerpt
 * holds its height. Where it can't be read, one quiet line says why.
 */
export function CodeExcerpt({
  path,
  file,
  mark,
  tone,
}: {
  path: string;
  file: TextFile | null;
  mark: ExcerptMark;
  tone: MarkTone;
}) {
  const shown = useShownPath()(path);
  const marked = mark.end - mark.start + 1;
  const range = mark.start === mark.end ? `L${mark.start}` : `L${mark.start}–${mark.end}`;
  const frame = (body: ReactNode, caption: ReactNode = range) => (
    <div className="min-w-0 overflow-hidden rounded-lg border border-border bg-background">
      <div className="flex h-7 items-center justify-between gap-3 border-b border-border bg-surface-recessed pl-3 pr-1 text-[11px] text-muted-foreground">
        <span className="flex min-w-0 items-center gap-2 font-mono">
          <span className="truncate text-foreground" title={path}>
            <ShownPath path={path} />
          </span>
          <span className="shrink-0 tabular-nums">{caption}</span>
        </span>
        <OpenFileButton path={path} line={mark.start} />
      </div>
      {body}
    </div>
  );

  if (file === null) {
    const rows = Math.min(marked, MAX_EXCERPT_LINES) + CONTEXT_LINES * 2;
    return frame(<Placeholder rows={rows} label={`Reading ${shown}`} />);
  }
  if (!file.ok) {
    return (
      <p className="m-0 flex min-w-0 items-start gap-1 text-xs leading-5 text-muted-foreground">
        <Icon name="FileQuestion" aria-hidden className="mt-0.5 size-3.5 shrink-0" />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          Couldn't show {shown}:{mark.start}: {file.error}
        </span>
      </p>
    );
  }
  const all = file.text.split(/\r?\n/);
  if (mark.start > all.length) {
    return (
      <p className="m-0 text-xs leading-5 text-muted-foreground">
        {shown} has {formatNumber(all.length)} lines; line {formatNumber(mark.start)} is past its
        end (the file changed since the report).
      </p>
    );
  }
  const from = Math.max(1, mark.start - CONTEXT_LINES);
  const cut = marked > MAX_EXCERPT_LINES;
  const to = Math.min(
    all.length,
    cut ? mark.start + MAX_EXCERPT_LINES - 1 : mark.end + CONTEXT_LINES,
  );
  const hidden = cut ? mark.end - to : 0;
  return frame(
    <>
      <ExcerptLines lines={all.slice(from - 1, to)} first={from} mark={mark} tone={tone} />
      {hidden > 0 ? (
        <p className="m-0 border-t border-border/60 px-3 py-1 text-[11px] leading-5 text-muted-foreground">
          {formatNumber(hidden)} more marked {hidden === 1 ? "line" : "lines"} to line{" "}
          {formatNumber(mark.end)}
        </p>
      ) : null}
    </>,
  );
}

function ExcerptLines({
  lines,
  first,
  mark,
  tone,
}: {
  lines: readonly string[];
  first: number;
  mark: ExcerptMark;
  tone: MarkTone;
}) {
  const width = String(first + lines.length - 1).length;
  return (
    <div className="max-h-[26rem] overflow-auto py-2 font-mono text-[11.5px] leading-5 [tab-size:2]">
      <div className="min-w-max">
        {lines.map((text, index) => {
          const number = first + index;
          const marked = number >= mark.start && number <= mark.end;
          const span =
            marked && number === mark.start && mark.column != null
              ? columnSpan(text, mark.column.start, mark.column.end)
              : null;
          return (
            <div
              key={number}
              className="flex"
              style={marked ? { backgroundColor: MARK_TINT[tone] } : undefined}
            >
              <span
                className={cn(
                  "sticky left-0 shrink-0 select-none border-l-2 bg-background pl-2 pr-3 text-right tabular-nums",
                  marked ? MARK_GUTTER[tone] : "border-transparent text-muted-foreground/70",
                )}
                style={{
                  minWidth: `${width + 2.5}ch`,
                  backgroundImage: marked
                    ? `linear-gradient(${MARK_TINT[tone]}, ${MARK_TINT[tone]})`
                    : undefined,
                }}
              >
                {number}
                {marked ? <span className="sr-only"> (marked)</span> : null}
              </span>
              <span
                className={cn(
                  "whitespace-pre pr-4",
                  marked ? "text-foreground" : "text-foreground/80",
                )}
              >
                {span === null ? (
                  text === "" ? (
                    " "
                  ) : (
                    text
                  )
                ) : (
                  <>
                    {text.slice(0, span[0])}
                    <span
                      className={cn(
                        "underline decoration-wavy decoration-[1.5px] underline-offset-[3px]",
                        MARK_UNDERLINE[tone],
                      )}
                    >
                      {text.slice(span[0], span[1])}
                    </span>
                    {text.slice(span[1])}
                  </>
                )}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

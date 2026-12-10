/**
 * Category breakdown strip and group headers for large diffs: surfaces Code
 * first, keeps Tests expanded after Code, and lets reviewers filter categories,
 * hide noise, or mark an entire category viewed in one click.
 */
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { memo, useCallback, useMemo, useState } from "react";
import {
  classifyFile,
  FILE_CATEGORIES,
  FILE_CATEGORY_GROUP_TITLE,
  FILE_CATEGORY_LABEL,
  startsCollapsedFile,
  summarizeFilesByCategory,
  type CategoryCounts,
  type FileCategory,
} from "../../core/file-category.ts";
import { viewedBlob } from "../../core/guide.ts";
import type { ChangeFile } from "../../core/review.ts";
import { cx, plural } from "../format.ts";
import { COARSE_TARGET_CLASS, Hint, TEXT_LINK } from "../ui.tsx";

export type CategoryFilter = "all" | FileCategory;

/** Compact line count formatter: `139` -> `"139"`, `10342` -> `"10.3k"`, `121400` -> `"121k"`. */
export function formatCompactLines(count: number): string {
  if (count < 1_000) return String(count);
  if (count >= 100_000) return `${Math.round(count / 1_000)}k`;
  const value = (count / 1_000).toFixed(1).replace(/\.0$/, "");
  return `${value}k`;
}

/** Whether a file list has enough category diversity or folded noise to warrant grouping controls. */
export function hasCategoryBreakdown(
  counts: CategoryCounts,
  files: readonly ChangeFile[],
): boolean {
  let nonEmpty = 0;
  for (const category of FILE_CATEGORIES) {
    if (counts[category].files > 0) nonEmpty += 1;
  }
  if (nonEmpty > 1) return true;
  return files.some((file) => startsCollapsedFile(file));
}

export function filterFilesByCategory<F extends ChangeFile>(
  files: readonly F[],
  category: CategoryFilter,
  hideNoise: boolean,
): F[] {
  if (category !== "all") {
    return files.filter((file) => classifyFile(file) === category);
  }
  if (!hideNoise) return [...files];
  return files.filter((file) => {
    const cat = classifyFile(file);
    return cat !== "generated" && cat !== "testdata";
  });
}

function isHiddenByFilter(
  file: ChangeFile | undefined,
  category: CategoryFilter,
  hideNoise: boolean,
): boolean {
  if (!file || (category === "all" && !hideNoise)) return false;
  const cat = classifyFile(file);
  if (category !== "all" && category !== cat) return true;
  return hideNoise && (cat === "generated" || cat === "testdata");
}

/** Shared filter state + reveal-clearing helper for FilesView and GuidedView. */
export function useCategoryFilterState<F extends ChangeFile>(files: readonly F[] | null) {
  const [category, setCategory] = useState<CategoryFilter>("all");
  const [hideNoise, setHideNoise] = useState(false);
  const toggleNoise = useCallback(() => setHideNoise((value) => !value), []);
  const fileByPath = useMemo(
    () => (files ? new Map(files.map((file) => [file.path, file])) : undefined),
    [files],
  );
  const visibleFiles = useMemo(
    () => (files ? filterFilesByCategory(files, category, hideNoise) : null),
    [files, category, hideNoise],
  );
  const grouped = useMemo(
    () => (files ? hasCategoryBreakdown(summarizeFilesByCategory(files), files) : false),
    [files],
  );
  const ensureVisible = useCallback(
    (targetPath: string) => {
      if (isHiddenByFilter(fileByPath?.get(targetPath), category, hideNoise)) {
        setCategory("all");
        setHideNoise(false);
      }
    },
    [fileByPath, category, hideNoise],
  );
  return {
    category,
    setCategory,
    hideNoise,
    toggleNoise,
    fileByPath,
    visibleFiles,
    grouped,
    ensureVisible,
  };
}

export const CategoryBar = memo(function CategoryBar({
  files,
  category,
  hideNoise,
  onCategory,
  onToggleNoise,
}: {
  files: readonly ChangeFile[];
  category: CategoryFilter;
  hideNoise: boolean;
  onCategory: (next: CategoryFilter) => void;
  onToggleNoise: () => void;
}) {
  const counts = useMemo(() => summarizeFilesByCategory(files), [files]);
  const show = useMemo(() => hasCategoryBreakdown(counts, files), [counts, files]);
  if (!show) return null;

  const noiseFiles = counts.generated.files + counts.testdata.files;

  return (
    <div
      data-testid="sc-category-bar"
      role="toolbar"
      aria-label="Filter files by category"
      className="flex min-w-0 items-center gap-1.5 overflow-x-auto py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      <Button
        type="button"
        size="sm"
        variant={category === "all" && !hideNoise ? "secondary" : "outline"}
        aria-pressed={category === "all" && !hideNoise}
        data-testid="sc-category-pill"
        data-category="all"
        onClick={() => {
          onCategory("all");
          if (hideNoise) onToggleNoise();
        }}
        className={cx("h-7 shrink-0 gap-1.5 whitespace-nowrap px-2.5 text-xs", COARSE_TARGET_CLASS)}
      >
        <span>All</span>
        <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
          {files.length}
        </span>
      </Button>
      {FILE_CATEGORIES.map((cat) => {
        const stat = counts[cat];
        if (stat.files === 0) return null;
        const active = category === cat;
        const dimmed =
          hideNoise && category === "all" && (cat === "generated" || cat === "testdata");
        const label = `${FILE_CATEGORY_LABEL[cat]}: ${plural(stat.files, "file")}, +${stat.additions.toLocaleString()} −${stat.deletions.toLocaleString()}`;
        return (
          <Hint key={cat} label={label}>
            <Button
              type="button"
              size="sm"
              variant={active ? "secondary" : "outline"}
              aria-pressed={active}
              data-testid="sc-category-pill"
              data-category={cat}
              onClick={() => onCategory(active ? "all" : cat)}
              className={cx(
                "h-7 shrink-0 gap-1.5 whitespace-nowrap px-2.5 text-xs",
                COARSE_TARGET_CLASS,
                dimmed && "opacity-55",
              )}
            >
              <span>{FILE_CATEGORY_LABEL[cat]}</span>
              <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                {stat.files}
              </span>
              {stat.additions > 0 ? (
                <span className="font-mono text-[11px] text-success-foreground tabular-nums">
                  +{formatCompactLines(stat.additions)}
                </span>
              ) : null}
            </Button>
          </Hint>
        );
      })}
      {noiseFiles > 0 ? (
        <Hint label="Hide generated files and test data from this view">
          <Button
            type="button"
            size="sm"
            variant={hideNoise && category === "all" ? "secondary" : "ghost"}
            aria-pressed={hideNoise && category === "all"}
            data-testid="sc-toggle-noise"
            onClick={() => {
              if (category !== "all") onCategory("all");
              onToggleNoise();
            }}
            className={cx(
              "ms-auto h-7 shrink-0 whitespace-nowrap px-2 text-xs text-muted-foreground hover:text-foreground",
              COARSE_TARGET_CLASS,
            )}
          >
            {hideNoise && category === "all"
              ? `Show noise (${noiseFiles})`
              : `Hide noise (${noiseFiles})`}
          </Button>
        </Hint>
      ) : null}
    </div>
  );
});

export function summarizeGroupFiles(files: readonly ChangeFile[], viewed: ReadonlySet<string>) {
  let additions = 0;
  let deletions = 0;
  let markable = 0;
  let marked = 0;
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
    if (viewedBlob(file) !== null) {
      markable += 1;
      if (viewed.has(file.path)) marked += 1;
    }
  }
  return { additions, deletions, markable, marked, allViewed: markable > 0 && marked === markable };
}

export const CategoryGroupHeader = memo(function CategoryGroupHeader({
  category,
  files,
  viewed,
  allOpen,
  canMarkViewed,
  onToggleOpen,
  onMarkViewed,
}: {
  category: FileCategory;
  files: readonly ChangeFile[];
  viewed: ReadonlySet<string>;
  allOpen: boolean;
  canMarkViewed: boolean;
  onToggleOpen: (files: readonly ChangeFile[], open: boolean) => void;
  onMarkViewed?: (files: readonly ChangeFile[], nextViewed: boolean) => void;
}) {
  const { additions, deletions, markable, marked, allViewed } = summarizeGroupFiles(files, viewed);
  const title = FILE_CATEGORY_GROUP_TITLE[category];

  return (
    <header
      data-testid="sc-category-group"
      data-category={category}
      className="mt-2 flex min-w-0 items-center justify-between gap-2 pt-1 first:mt-0"
    >
      <div className="flex min-w-0 items-center gap-2">
        <h3
          className="m-0 min-w-0 truncate text-[13px] leading-5 font-semibold text-foreground"
          title={title}
        >
          {title}
        </h3>
        <Badge variant="count" className="shrink-0">
          {files.length}
        </Badge>
        <span className="shrink-0 font-mono text-[11px] whitespace-nowrap tabular-nums">
          <span className="text-success-foreground">+{formatCompactLines(additions)}</span>{" "}
          <span className="text-destructive-text">−{formatCompactLines(deletions)}</span>
        </span>
        {canMarkViewed && markable > 0 ? (
          <span className="hidden shrink-0 text-[11px] whitespace-nowrap text-(--tertiary-foreground) tabular-nums @md:inline">
            {marked}/{markable} viewed
          </span>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Button
          type="button"
          variant="link"
          size="sm"
          data-testid="sc-group-toggle-open"
          onClick={() => onToggleOpen(files, !allOpen)}
          className={cx(TEXT_LINK, "whitespace-nowrap", COARSE_TARGET_CLASS)}
        >
          {allOpen ? "Collapse" : "Expand"}
        </Button>
        {canMarkViewed && markable > 0 && onMarkViewed ? (
          <Button
            type="button"
            variant="link"
            size="sm"
            data-testid="sc-group-mark-viewed"
            onClick={() => onMarkViewed(files, !allViewed)}
            className={cx(TEXT_LINK, "whitespace-nowrap", COARSE_TARGET_CLASS)}
          >
            {allViewed ? "Unmark viewed" : "Mark viewed"}
          </Button>
        ) : null}
      </div>
    </header>
  );
});

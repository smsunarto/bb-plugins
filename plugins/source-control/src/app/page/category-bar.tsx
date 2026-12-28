/**
 * One filter for the reading order, tree, diff cards and file navigation. Selecting a
 * review item may reveal a hidden file without discarding unrelated filters.
 */
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import {
  DropdownMenuCheckboxItem,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@bb-plugins/ui/dropdown-menu";
import { memo, useCallback, useMemo, useState } from "react";
import {
  classifyFile,
  FILE_CATEGORIES,
  FILE_CATEGORY_GROUP_TITLE,
  FILE_CATEGORY_LABEL,
  startsCollapsedFile,
  summarizeFilesByCategory,
  type FileCategory,
} from "../../core/file-category.ts";
import { viewedBlob } from "../../core/guide.ts";
import type { ChangeFile } from "../../core/review.ts";
import { cx } from "../format.ts";
import { REVIEW_TARGET, TEXT_LINK } from "../ui.tsx";

type CategoryFilter = "all" | "no-generated" | FileCategory;

/** Compact line counts for the file, group and stack controls. */
export function formatCompactLines(count: number): string {
  if (count < 1_000) return String(count);
  if (count >= 100_000) return `${Math.round(count / 1_000)}k`;
  const value = (count / 1_000).toFixed(1).replace(/\.0$/, "");
  return `${value}k`;
}

function matches(file: ChangeFile, category: CategoryFilter) {
  if (category === "all") return true;
  const kind = classifyFile(file);
  return category === "no-generated"
    ? kind !== "generated" && kind !== "testdata"
    : category === kind;
}

export function useCategoryFilterState(
  files: readonly ChangeFile[] | null,
  viewed: ReadonlySet<string> | null,
) {
  const [category, setCategory] = useState<CategoryFilter>("all");
  const [hideViewed, setHideViewed] = useState(false);
  const fileByPath = useMemo(
    () => (files ? new Map(files.map((file) => [file.path, file])) : undefined),
    [files],
  );
  const counts = useMemo(() => summarizeFilesByCategory(files ?? []), [files]);
  const categories = useMemo(() => FILE_CATEGORIES.filter((c) => counts[c].files > 0), [counts]);
  const grouped = useMemo(
    () => categories.length > 1 || Boolean(files?.some(startsCollapsedFile)),
    [categories, files],
  );
  const active = category !== "all" || hideViewed;
  const visibleFiles = useMemo(() => {
    if (!files || !active) return files;
    return files.filter(
      (file) => matches(file, category) && !(hideViewed && viewed?.has(file.path)),
    );
  }, [files, active, category, hideViewed, viewed]);
  const ensureVisible = useCallback(
    (path: string) => {
      const file = fileByPath?.get(path);
      if (file && !matches(file, category)) setCategory("all");
      if (hideViewed && viewed?.has(path)) setHideViewed(false);
    },
    [fileByPath, category, hideViewed, viewed],
  );
  const reset = useCallback(() => {
    setCategory("all");
    setHideViewed(false);
  }, []);
  const label =
    category === "all"
      ? hideViewed
        ? "Unviewed"
        : "Display"
      : category === "no-generated"
        ? "Filtered"
        : FILE_CATEGORY_LABEL[category];
  return {
    fileByPath,
    visibleFiles,
    grouped,
    ensureVisible,
    filters: {
      active,
      label,
      category,
      setCategory,
      hideViewed,
      setHideViewed,
      reset,
      counts,
      categories,
      viewed,
    },
  };
}

export type FileFilters = ReturnType<typeof useCategoryFilterState>["filters"];

export function FileFilterItems({ filters }: { filters: FileFilters }) {
  const {
    active,
    category,
    setCategory,
    hideViewed,
    setHideViewed,
    reset,
    counts,
    categories,
    viewed,
  } = filters;
  const generated = counts.generated.files + counts.testdata.files;
  if (!viewed && categories.length < 2 && !active) return null;
  return (
    <>
      <DropdownMenuGroup data-testid="sc-category-bar">
        <DropdownMenuLabel>Files</DropdownMenuLabel>
        {categories.length > 1
          ? categories.map((cat) => {
              const stat = counts[cat];
              return (
                <DropdownMenuCheckboxItem
                  key={cat}
                  data-testid="sc-category-pill"
                  data-category={cat}
                  checked={category === cat}
                  onCheckedChange={(on) => setCategory(on ? cat : "all")}
                  className="gap-2"
                >
                  <span className="flex-1">{FILE_CATEGORY_LABEL[cat]}</span>
                  <span className="text-xs text-muted-foreground tabular-nums">{stat.files}</span>
                  <span className="font-mono text-[11px] text-success-foreground">
                    +{formatCompactLines(stat.additions)}
                  </span>
                  <span className="font-mono text-[11px] text-destructive-text">
                    −{formatCompactLines(stat.deletions)}
                  </span>
                </DropdownMenuCheckboxItem>
              );
            })
          : null}
        {generated > 0 && categories.length > 1 ? (
          <DropdownMenuCheckboxItem
            data-testid="sc-toggle-noise"
            checked={category === "no-generated"}
            onCheckedChange={(on) => setCategory(on ? "no-generated" : "all")}
          >
            Hide generated and test data
          </DropdownMenuCheckboxItem>
        ) : null}
        {viewed ? (
          <DropdownMenuCheckboxItem checked={hideViewed} onCheckedChange={setHideViewed}>
            Hide viewed files
          </DropdownMenuCheckboxItem>
        ) : null}
        {active ? <DropdownMenuItem onSelect={reset}>Show all files</DropdownMenuItem> : null}
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
    </>
  );
}

export function FilteredOut({ onReset }: { onReset: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 py-10 text-center">
      <output className="text-sm text-muted-foreground">No files match these filters.</output>
      <Button size="sm" variant="outline" onClick={onReset}>
        Show all files
      </Button>
    </div>
  );
}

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
          className={cx(TEXT_LINK, "whitespace-nowrap max-md:text-sm", REVIEW_TARGET)}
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
            className={cx(TEXT_LINK, "whitespace-nowrap max-md:text-sm", REVIEW_TARGET)}
          >
            {allViewed ? "Unmark viewed" : "Mark viewed"}
          </Button>
        ) : null}
      </div>
    </header>
  );
});

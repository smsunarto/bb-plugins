/** File jumps always follow the same order as the diff cards, including a guide's sections. */
import { Button } from "@bb-plugins/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { Icon } from "@bb-plugins/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@bb-plugins/ui/popover";
import { Separator } from "@bb-plugins/ui/separator";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { useMemo, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { viewedBlob, type ResolvedGroup } from "../../core/guide.ts";
import type { ChangeFile } from "../../core/review.ts";
import { FileName, FileStatus } from "../file-cards.tsx";
import { cx } from "../format.ts";
import { Hint } from "../ui.tsx";
import { FileFilterItems, type FileFilters } from "./category-bar.tsx";
import type { Reading } from "./files-view.tsx";
import { JumpList, PICKER } from "./jump-list.tsx";

export type FileNavigation = {
  files: readonly ChangeFile[];
  reading: Reading;
  onPick: (path: string) => void;
  guide?: { groups: readonly ResolvedGroup[]; onPick: (id: string) => void };
  filters: FileFilters;
  setOpen: (paths: readonly string[], open: boolean) => void;
};

type Target = { kind: "section"; id: string; title: string } | { kind: "file"; file: ChangeFile };
function targets(
  files: readonly ChangeFile[],
  groups: readonly ResolvedGroup[] | undefined,
  search: string,
): Target[] {
  const terms = search.trim().toLowerCase().split(/\s+/);
  const matches = (value: string) => {
    const lower = value.toLowerCase();
    return terms.every((term) => lower.includes(term));
  };
  const rows: Target[] = [];
  if (groups && groups.length > 1) {
    for (const group of groups) {
      if (matches(group.title)) rows.push({ kind: "section", id: group.id, title: group.title });
      for (const file of group.files) if (matches(file.path)) rows.push({ kind: "file", file });
    }
  } else {
    for (const file of files) if (matches(file.path)) rows.push({ kind: "file", file });
  }
  return rows;
}

const rowKey = (row: Target) =>
  row.kind === "file" ? "file:" + row.file.path : "section:" + row.id;

/** Mounted only while searching. The field keeps focus as the active row moves through the window. */
function FileResults({
  navigation,
  current,
  close,
}: {
  navigation: FileNavigation;
  current: string | null;
  close: () => void;
}) {
  const [search, setSearch] = useState("");
  const { files, guide, filters, onPick } = navigation;
  const groups = guide?.groups;
  const rows = useMemo(() => targets(files, groups, search), [files, groups, search]);
  const choose = (target: Target) => {
    close();
    if (target.kind === "file") onPick(target.file.path);
    else guide?.onPick(target.id);
  };
  return (
    <JumpList
      rows={rows}
      label="Find file"
      placeholder={guide ? "Find file or section…" : "Find file…"}
      listLabel="Jump to file"
      empty={filters.active ? "No matches in the filtered files." : "No matching files."}
      rowKey={rowKey}
      title={(row) => (row.kind === "file" ? row.file.path : row.title)}
      current={(row) => row.kind === "file" && row.file.path === current}
      onSearch={setSearch}
      onPick={choose}
    >
      {(target) =>
        target.kind === "section" ? (
          <>
            <Icon name="ListTodo" aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 truncate font-medium">{target.title}</span>
          </>
        ) : (
          <>
            <FileStatus kind={target.file.kind} />
            <FileName path={target.file.path} />
            {filters.viewed?.has(target.file.path) ? (
              <Icon
                name="Check"
                aria-label="Viewed"
                className="size-4 shrink-0 text-success-foreground"
              />
            ) : null}
          </>
        )
      }
    </JumpList>
  );
}

function FilePicker({
  navigation,
  current,
}: {
  navigation: FileNavigation;
  current: string | null;
}) {
  const [open, setOpen] = useState(false);
  const label = navigation.guide ? "Jump to file or section" : "Jump to file";
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          aria-label={label}
          data-testid={navigation.guide ? "sc-guide-jump" : "sc-mobile-file-jump"}
          className="min-w-0 shrink gap-2 px-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
        >
          <Icon name="Search" aria-hidden />
          <span className="min-w-0 truncate" title={current ?? label}>
            {current?.split("/").at(-1) ?? "Find file"}
          </span>
          <Icon name="ChevronDown" aria-hidden className="text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        aria-label={label}
        align="start"
        mobileTitle={label}
        collisionPadding={8}
        className={PICKER}
      >
        {open ? (
          <FileResults navigation={navigation} current={current} close={() => setOpen(false)} />
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

type Presentation = {
  split: boolean;
  canSplit: boolean;
  wrap: boolean;
  toggleSplit: () => void;
  toggleWrap: () => void;
};

function fileIndex({ files, guide }: FileNavigation, path: string | null) {
  // The overview can open on an introduction before the first file comes
  // into view. Its first Next must land on that first file.
  const index = files.findIndex((file) => file.path === path);
  return guide ? index : Math.max(0, index);
}

function nextUnviewed(
  files: readonly ChangeFile[],
  index: number,
  viewed: ReadonlySet<string> | null,
) {
  if (!viewed) return null;
  const count = index < 0 ? files.length : files.length - 1;
  for (let offset = 1; offset <= count; offset++) {
    const file = files[(index + offset) % files.length]!;
    if (!viewed.has(file.path) && viewedBlob(file) !== null) return file;
  }
  return null;
}

function DiffMenu({
  navigation,
  display,
  unviewed,
}: {
  navigation: FileNavigation;
  display: Presentation;
  unviewed: ChangeFile | null;
}) {
  const { filters, files, onPick } = navigation;
  const fold = (open: boolean) =>
    navigation.setOpen(
      files.map((file) => file.path),
      open,
    );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant={filters.active ? "secondary" : "ghost"}
          tone={filters.active ? "default" : "muted"}
          size="sm"
          aria-label="Diff options"
          className="gap-1.5 px-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
        >
          <Icon name="SlidersHorizontal" aria-hidden />
          <span className={cx("text-xs", !filters.active && "hidden @lg/diff:inline")}>
            {filters.label}
          </span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        mobileTitle="Diff options"
        align="end"
        collisionPadding={8}
        className="max-h-[var(--radix-dropdown-menu-content-available-height,80dvh)] min-w-64 overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        <FileFilterItems filters={filters} />
        <DropdownMenuGroup>
          <DropdownMenuCheckboxItem checked={display.wrap} onCheckedChange={display.toggleWrap}>
            Wrap long lines
          </DropdownMenuCheckboxItem>
          {display.canSplit ? (
            <DropdownMenuCheckboxItem checked={display.split} onCheckedChange={display.toggleSplit}>
              Split diff
            </DropdownMenuCheckboxItem>
          ) : null}
          {unviewed ? (
            <DropdownMenuItem onSelect={() => onPick(unviewed.path)}>
              Next unviewed file
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem disabled={!files.length} onSelect={() => fold(false)}>
            Collapse all
          </DropdownMenuItem>
          <DropdownMenuItem disabled={!files.length} onSelect={() => fold(true)}>
            Expand all
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const TOOLBAR =
  "flex min-h-11 min-w-0 shrink-0 items-center gap-1 border-b border-border-hairline px-1 py-1 @lg/diff:px-2 @3xl/diff:px-4";

function FileToolbar({
  navigation,
  display,
}: {
  navigation: FileNavigation;
  display: Presentation;
}) {
  const { files, filters, reading, onPick } = navigation;
  const read = useSyncExternalStore(reading.subscribe, reading.get, reading.get);
  const index = fileIndex(navigation, read);
  const previous = files[index - 1];
  const next = files[index + 1];
  const unviewed = nextUnviewed(files, index, filters.viewed);
  return (
    <nav aria-label="File navigation" data-testid="sc-file-toolbar" className={TOOLBAR}>
      {files.length > 0 ? (
        <>
          <FilePicker navigation={navigation} current={files[index]?.path ?? null} />
          {files.length > 1 ? (
            <div className="flex shrink-0 items-center">
              <Hint label="Previous file (Alt + ↑)">
                <Button
                  size="icon-xs"
                  variant="ghost"
                  tone="muted"
                  aria-label="Previous file"
                  aria-keyshortcuts="Alt+ArrowUp"
                  disabled={!previous}
                  onClick={() => previous && onPick(previous.path)}
                  className="pointer-coarse:size-11"
                >
                  <Icon name="ChevronUp" aria-hidden />
                </Button>
              </Hint>
              <span
                aria-live="polite"
                className="px-1 text-xs whitespace-nowrap text-muted-foreground tabular-nums"
              >
                {index < 0 ? `${files.length} files` : `${index + 1} / ${files.length}`}
              </span>
              <Hint label="Next file (Alt + ↓)">
                <Button
                  size="icon-xs"
                  variant="ghost"
                  tone="muted"
                  aria-label="Next file"
                  aria-keyshortcuts="Alt+ArrowDown"
                  disabled={!next}
                  onClick={() => next && onPick(next.path)}
                  className="pointer-coarse:size-11"
                >
                  <Icon name="ChevronDown" aria-hidden />
                </Button>
              </Hint>
            </div>
          ) : null}
        </>
      ) : (
        <span className="min-w-0 truncate px-2 text-xs text-muted-foreground">
          No matching files
        </span>
      )}
      <div className="ms-auto flex shrink-0 items-center gap-1">
        {unviewed && filters.viewed?.size ? (
          <Button
            variant="ghost"
            tone="muted"
            size="sm"
            className="hidden @2xl/diff:inline-flex"
            aria-label="Next unviewed file"
            onClick={() => onPick(unviewed.path)}
          >
            Next unviewed
          </Button>
        ) : null}
        {display.canSplit ? (
          <Hint label={display.split ? "Show unified diff" : "Show split diff"}>
            <Button
              size="icon-sm"
              variant="ghost"
              tone="muted"
              aria-label="Split diff"
              aria-pressed={display.split}
              className="pointer-coarse:size-11 aria-pressed:bg-state-active aria-pressed:text-foreground"
              onClick={display.toggleSplit}
            >
              <Icon name="Columns2" aria-hidden />
            </Button>
          </Hint>
        ) : null}
        <Hint label="Wrap long lines">
          <Button
            size="icon-sm"
            variant="ghost"
            tone="muted"
            aria-label="Wrap long lines"
            aria-pressed={display.wrap}
            className="hidden pointer-coarse:size-11 aria-pressed:bg-state-active aria-pressed:text-foreground @lg/diff:inline-flex"
            onClick={display.toggleWrap}
          >
            <Icon name="TextWrap" aria-hidden />
          </Button>
        </Hint>
        <Separator orientation="vertical" className="mx-1 hidden h-4 self-center @lg/diff:block" />
        <DiffMenu navigation={navigation} display={display} unviewed={unviewed} />
      </div>
    </nav>
  );
}

/** File shortcuts stay inside this diff. Portaled menus and comment editors own their own keys. */
export function FileWorkspace({
  navigation: given,
  display,
  children,
}: {
  navigation: FileNavigation | "loading" | null;
  /** The toolbar's switches, for a `navigation` with files. */
  display?: Presentation;
  children: ReactNode;
}) {
  const navigation = given === "loading" ? null : given;
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (
      !navigation ||
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      !event.altKey ||
      event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      !(event.target instanceof Element) ||
      !event.currentTarget.contains(event.target) ||
      event.target.closest(
        "input,textarea,select,[contenteditable],[role=combobox],[aria-haspopup]",
      )
    )
      return;
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    const file = navigation.files[fileIndex(navigation, navigation.reading.get()) + step];
    if (file) {
      event.preventDefault();
      navigation.onPick(file.path);
    }
  };
  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Shortcuts bubble from the controls in this review only.
    <section
      aria-label="Code changes"
      className="@container/diff flex min-h-0 min-w-0 flex-1 flex-col"
      onKeyDown={onKeyDown}
    >
      {given === "loading" ? (
        // As tall as the toolbar, whose buttons are 44px under a finger.
        <div className={cx(TOOLBAR, "pointer-coarse:h-[53px]")}>
          <Skeleton className="mx-2 h-4 w-32" />
        </div>
      ) : null}
      {navigation && display ? <FileToolbar navigation={navigation} display={display} /> : null}
      {children}
    </section>
  );
}

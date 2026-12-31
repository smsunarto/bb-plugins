import { observeSharedResize } from "@bb-plugins/ui/lib/shared-resize-observer";
import { useState, type RefObject, useCallback, useEffect, useRef, type ReactNode } from "react";
import {
  experimental_PluginIcon as PluginIcon,
  experimental_PromptMentionIcon as PromptMentionIcon,
  experimental_ThreadTitleText as ThreadTitle,
  experimental_useThreadTitleDisplayText as useThreadTitleDisplayText,
  type ExperimentalComposerCommandSuggestion,
  type ExperimentalComposerCommandSuggestionGroup,
  type ExperimentalComposerCommandTrigger,
  type ExperimentalComposerThreadRelation,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Pill } from "@bb-plugins/ui/pill";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Spinner } from "@bb-plugins/ui/spinner";
import { TruncateStart } from "@bb-plugins/ui/truncate-start";
import { cn } from "@bb-plugins/ui/utils";
import { commandMentionTarget } from "../../core/mentions";
import {
  typeaheadSuggestionKey,
  type MenuMentionGroup,
  type MenuMentionSuggestion,
  type TypeaheadMenuState,
  type TypeaheadSuggestion,
} from "./typeahead-suggestions";

interface MentionMenuProps {
  state: TypeaheadMenuState;
  selectedIndex: number;
  /** The listbox id the editor names in `aria-controls`; rows take ids from it. */
  listboxId: string;
  onApply: (item: TypeaheadSuggestion) => void;
  onRetry: () => void;
  onDismiss?: () => void;
}

/** The DOM id of a typeahead row, for the editor's `aria-activedescendant`. */
export function typeaheadOptionId(listboxId: string, index: number): string {
  return `${listboxId}-option-${index}`;
}

interface MentionResultsProps {
  listboxId: string;
  groups: readonly MenuMentionGroup[];
  refreshing: boolean;
  selectedIndex: number;
  onApply: (item: TypeaheadSuggestion) => void;
  onDismiss?: () => void;
  registerItem: (index: number, element: HTMLButtonElement | null) => void;
}

interface CommandResultsProps {
  scrollRef: RefObject<HTMLDivElement | null>;
  listboxId: string;
  groups: readonly ExperimentalComposerCommandSuggestionGroup[];
  refreshing: boolean;
  trigger: ExperimentalComposerCommandTrigger;
  selectedIndex: number;
  onApply: (item: TypeaheadSuggestion) => void;
  onDismiss?: () => void;
  registerItem: (index: number, element: HTMLButtonElement | null) => void;
}

type PathMentionSuggestion = Extract<MenuMentionSuggestion, { kind: "path" }>;
type SecondaryContextKind = "path" | "project";

function getPathSectionLabel(item: PathMentionSuggestion): string {
  if (item.mention.source === "thread-storage") {
    return "Thread storage";
  }
  // bb 0.52 names the checkout's files "Folder" (it said "Workspace" through 0.51).
  return "Folder";
}

function directoryFromPath(path: string): string {
  const lastSlash = path.lastIndexOf("/");
  return lastSlash === -1 ? "" : path.slice(0, lastSlash);
}

const THREAD_MENTION_RELATION_LABEL: Record<ExperimentalComposerThreadRelation, string> = {
  parent: "parent",
  child: "child thread",
  "same-parent": "same parent",
  "same-environment": "same environment",
};

const THREAD_MENTION_RELATION_COMPACT_LABEL: Record<ExperimentalComposerThreadRelation, string> = {
  parent: "parent",
  child: "child thread",
  "same-parent": "same parent",
  "same-environment": "same env",
};

function threadMentionRelationLabel(
  relation: ExperimentalComposerThreadRelation | null,
): string | null {
  return relation === null ? null : THREAD_MENTION_RELATION_LABEL[relation];
}

function ThreadRelationPill({ relation }: { relation: ExperimentalComposerThreadRelation }) {
  const label = THREAD_MENTION_RELATION_LABEL[relation];
  const compactLabel = THREAD_MENTION_RELATION_COMPACT_LABEL[relation];
  return (
    <Pill variant="secondary" size="sm">
      {label === compactLabel ? (
        label
      ) : (
        <>
          <span className="@max-[26rem]/mention-menu:hidden">{label}</span>
          <span className="hidden @max-[26rem]/mention-menu:inline">{compactLabel}</span>
        </>
      )}
    </Pill>
  );
}

function getMentionTitle(item: MenuMentionSuggestion): string {
  if (item.kind === "thread") {
    const relationLabel = threadMentionRelationLabel(item.relation);
    return [item.title || item.text, item.projectName, relationLabel]
      .filter((part): part is string => part !== null)
      .join(" · ");
  }

  if (item.kind === "project") {
    return `Project: ${item.mention.label}`;
  }

  if (item.kind === "section") {
    return `Section: ${item.mention.label}`;
  }

  if (item.kind === "plugin") {
    return `${item.providerLabel}: ${item.mention.label}`;
  }

  if (item.kind === "attachment") {
    return `Attachment: ${item.mention.label}`;
  }

  return `${getPathSectionLabel(item)}: ${item.mention.path}`;
}

const ROW_CLASS = "min-h-7 px-2 py-1 max-md:min-h-11 pointer-coarse:min-h-11";
const ROW_ICON_CLASS = "size-3.5 shrink-0 text-muted-foreground";

function getCommandIcon(
  item: ExperimentalComposerCommandSuggestion,
  trigger: ExperimentalComposerCommandTrigger,
): ReactNode {
  if (item.pluginId !== undefined) {
    return <PluginIcon pluginId={item.pluginId} icon={null} className={ROW_ICON_CLASS} />;
  }
  return (
    <PromptMentionIcon mention={commandMentionTarget(item, trigger)} className={ROW_ICON_CLASS} />
  );
}

function MutedTrailing({ children }: { children: string }) {
  return (
    <span className="truncate text-subtle-foreground [flex-shrink:9999]" title={children}>
      {children}
    </span>
  );
}

function MutedTrailingPath({ children }: { children: string }) {
  return (
    <TruncateStart className="text-subtle-foreground [flex-shrink:9999]">{children}</TruncateStart>
  );
}

interface SuggestionRowProps {
  listboxId: string;
  index: number;
  selectedIndex: number;
  icon: ReactNode;
  primary: ReactNode;
  trailing: ReactNode;
  badge?: ReactNode;
  title: string;
  onApply: () => void;
  registerItem: (index: number, element: HTMLButtonElement | null) => void;
}

function SuggestionRow({
  listboxId,
  index,
  selectedIndex,
  icon,
  primary,
  trailing,
  badge,
  title,
  onApply,
  registerItem,
}: SuggestionRowProps) {
  const isSelected = index === selectedIndex;
  return (
    // The editor keeps focus and points at the highlighted row through aria-activedescendant.
    <button
      ref={(element) => {
        registerItem(index, element);
      }}
      id={typeaheadOptionId(listboxId, index)}
      type="button"
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a native <option> cannot hold the icon, pill and trailing text.
      role="option"
      aria-selected={isSelected}
      tabIndex={-1}
      onMouseDown={(event) => {
        event.preventDefault();
        onApply();
      }}
      className={cn(
        "grid w-full scroll-mt-7 content-center rounded text-left text-xs pointer-coarse:scroll-mt-11",
        ROW_CLASS,
        isSelected ? "bg-state-active text-foreground" : "hover:bg-state-hover",
      )}
      title={title}
    >
      <div className="flex min-w-0 items-center gap-1">
        {icon}
        {typeof primary === "string" ? (
          <span className="truncate text-foreground">{primary}</span>
        ) : (
          primary
        )}
        {trailing}
        {badge === undefined ? null : <span className="ml-auto shrink-0">{badge}</span>}
      </div>
    </button>
  );
}

type ThreadMentionSuggestion = Extract<MenuMentionSuggestion, { kind: "thread" }>;

function ThreadSuggestionRow({
  item,
  ...rowProps
}: Omit<SuggestionRowProps, "primary" | "title"> & {
  item: ThreadMentionSuggestion;
}) {
  const threadTitle = item.title || "Untitled thread";
  const displayTitle = useThreadTitleDisplayText(threadTitle);
  return (
    <SuggestionRow
      {...rowProps}
      primary={<ThreadTitle title={threadTitle} className="text-foreground" />}
      title={getMentionTitle({ ...item, title: displayTitle })}
    />
  );
}

function CloseSuggestionsButton({ onDismiss }: { onDismiss: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-label="Close suggestions"
      onMouseDown={(event) => event.preventDefault()}
      onClick={onDismiss}
      className="size-11 shrink-0 text-muted-foreground"
    >
      <Icon name="X" className="size-4" aria-hidden />
    </Button>
  );
}

function MenuStatusRow({
  children,
  onDismiss,
  className,
}: {
  children: ReactNode;
  onDismiss?: () => void;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "text-xs",
        onDismiss ? "flex h-11 items-center justify-between pl-3 pr-1" : "px-3 py-2",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2">{children}</div>
      {onDismiss ? <CloseSuggestionsButton onDismiss={onDismiss} /> : null}
    </div>
  );
}

function MenuSectionHeader({
  id,
  label,
  refreshing = false,
  onDismiss,
}: {
  id?: string;
  label: ReactNode;
  refreshing?: boolean;
  onDismiss?: () => void;
}) {
  return (
    <div
      className={cn(
        "sticky top-0 z-10 bg-background text-xs text-muted-foreground",
        onDismiss
          ? "flex h-11 items-center justify-between pl-3 pr-1"
          : "flex items-center px-3 pb-1 pt-2",
      )}
    >
      <span className="flex min-w-0 items-center gap-1">
        <span id={id}>{label}</span>
        <output
          aria-label={refreshing ? "Updating results" : undefined}
          className={cn("flex", !refreshing && "invisible")}
        >
          <Spinner className="size-3" />
        </output>
      </span>
      {onDismiss ? <CloseSuggestionsButton onDismiss={onDismiss} /> : null}
    </div>
  );
}

const PLACEHOLDER_WIDTHS = ["w-2/5", "w-3/5", "w-1/3", "w-1/2", "w-1/4"];

/** Rows still loading, in the size of the rows that take their place. */
function PlaceholderRows({ count }: { count: number }) {
  return (
    <div aria-hidden className="flex flex-col px-1">
      {PLACEHOLDER_WIDTHS.slice(0, count).map((width) => (
        <div key={width} className={cn("flex items-center gap-1", ROW_CLASS)}>
          <Skeleton className="size-3.5 shrink-0" />
          <Skeleton className={cn("h-3", width)} />
        </div>
      ))}
    </div>
  );
}

function ErrorRow({
  command,
  onRetry,
  onDismiss,
}: {
  command: boolean;
  onRetry: () => void;
  onDismiss?: () => void;
}) {
  const message = command ? "Failed to load commands" : "Failed to load suggestions";
  return (
    // No taller than its button on a touch screen, which is what the list's scroll padding clears.
    <MenuStatusRow
      onDismiss={onDismiss}
      className="text-destructive max-md:py-0 pointer-coarse:py-0"
    >
      <span title={message} className="truncate">
        {message}
      </span>
      <Button
        type="button"
        variant="link"
        size="sm"
        // The menu closes when the editor loses focus.
        onMouseDown={(event) => event.preventDefault()}
        onClick={onRetry}
        className="h-auto p-0 text-xs text-foreground max-md:size-11 pointer-coarse:size-11"
      >
        Retry
      </Button>
    </MenuStatusRow>
  );
}

function groupStartIndexes(groups: readonly { suggestions: readonly unknown[] }[]): number[] {
  return groups.map((_group, index) =>
    groups.slice(0, index).reduce((count, group) => count + group.suggestions.length, 0),
  );
}

function MentionResults({
  listboxId,
  groups,
  refreshing,
  selectedIndex,
  onApply,
  onDismiss,
  registerItem,
}: MentionResultsProps) {
  if (groups.length === 0) {
    return (
      <MenuStatusRow onDismiss={onDismiss} className="text-muted-foreground">
        No matching mentions
      </MenuStatusRow>
    );
  }

  const startIndexes = groupStartIndexes(groups);
  return (
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- rows are rich buttons, not native options.
    <div id={listboxId} role="listbox" aria-label="Mentions" className="pb-1">
      {groups.map((group, groupIndex) => {
        const startIndex = startIndexes[groupIndex]!;
        return (
          <div
            key={group.key}
            // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a listbox groups options with role="group"; a fieldset is for form controls.
            role="group"
            aria-labelledby={`${listboxId}-group-${groupIndex}`}
          >
            <MenuSectionHeader
              id={`${listboxId}-group-${groupIndex}`}
              label={group.label}
              refreshing={groupIndex === 0 && refreshing}
              onDismiss={groupIndex === 0 ? onDismiss : undefined}
            />
            <div className="flex flex-col px-1">
              {group.suggestions.map((item, itemIndex) => {
                const index = startIndex + itemIndex;
                let primary = item.mention.label;
                let secondaryContext: string | null = null;
                let secondaryContextKind: SecondaryContextKind | null = null;

                if (item.kind === "thread") {
                  primary = item.title || "Untitled thread";
                  secondaryContext = item.projectName;
                  secondaryContextKind = item.projectName === null ? null : "project";
                } else if (item.kind === "plugin") {
                  secondaryContext = item.subtitle;
                  secondaryContextKind = item.subtitle === null ? null : "project";
                } else if (item.kind === "path") {
                  const directory = directoryFromPath(item.mention.path);
                  secondaryContext = directory || null;
                  secondaryContextKind = directory ? "path" : null;
                }

                const rowProps = {
                  listboxId,
                  index,
                  selectedIndex,
                  icon: <PromptMentionIcon mention={item.mention} className={ROW_ICON_CLASS} />,
                  trailing:
                    secondaryContext === null ? null : secondaryContextKind === "path" ? (
                      <MutedTrailingPath>{secondaryContext}</MutedTrailingPath>
                    ) : (
                      <MutedTrailing>{secondaryContext}</MutedTrailing>
                    ),
                  onApply: () => onApply(item),
                  registerItem,
                };

                return item.kind === "thread" ? (
                  <ThreadSuggestionRow
                    key={item.key}
                    {...rowProps}
                    item={item}
                    badge={
                      item.relation === null ? undefined : (
                        <ThreadRelationPill relation={item.relation} />
                      )
                    }
                  />
                ) : (
                  <SuggestionRow
                    key={item.key}
                    {...rowProps}
                    primary={primary}
                    title={getMentionTitle(item)}
                  />
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

const COMMAND_ROW_HEIGHT_ESTIMATE = 28;
const COMMAND_WINDOW_OVERSCAN = 4;
const COMMAND_WINDOW_THRESHOLD = 24;

interface CommandWindow {
  start: number;
  end: number;
  stride: number;
}

function WindowedCommandRows({
  groups,
  groupIndex,
  selected,
  scrollRef,
  renderRow,
}: {
  groups: CommandResultsProps["groups"];
  groupIndex: number;
  selected: number;
  scrollRef: CommandResultsProps["scrollRef"];
  renderRow: (index: number) => ReactNode;
}) {
  const count = groups[groupIndex]!.suggestions.length;
  const listRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<CommandWindow>({
    start: 0,
    end: 12,
    stride: COMMAND_ROW_HEIGHT_ESTIMATE,
  });

  // Recheck the height as soon as rows return, even if scrolling has stopped.
  const hasRows = layout.start < layout.end || (selected >= 0 && selected < count);
  const lastStride = useRef(COMMAND_ROW_HEIGHT_ESTIMATE);
  useEffect(() => {
    const viewport = scrollRef.current;
    const list = listRef.current;
    if (!viewport || !list) return;

    const readWindow = (): CommandWindow => {
      const row = hasRows ? list.firstElementChild : null;
      const measured = row instanceof HTMLElement ? row.offsetHeight : 0;
      if (measured > 0) lastStride.current = measured;
      const stride = lastStride.current;
      const count = groups[groupIndex]!.suggestions.length;
      const top = viewport.getBoundingClientRect().top - list.getBoundingClientRect().top;
      const bottom = top + viewport.clientHeight;
      const start = Math.min(
        count,
        Math.max(0, Math.floor(top / stride) - COMMAND_WINDOW_OVERSCAN),
      );
      const end = Math.max(
        start,
        Math.min(count, Math.ceil(bottom / stride) + COMMAND_WINDOW_OVERSCAN),
      );
      return { start, end, stride };
    };
    const applyWindow = (next: CommandWindow) => {
      setLayout((current) =>
        current.start === next.start && current.end === next.end && current.stride === next.stride
          ? current
          : next,
      );
    };
    const onScroll = () => applyWindow(readWindow());

    onScroll();
    viewport.addEventListener("scroll", onScroll, { passive: true });
    const unobserve = observeSharedResize(viewport, {
      read: readWindow,
      write: applyWindow,
    });
    return () => {
      viewport.removeEventListener("scroll", onScroll);
      unobserve();
    };
  }, [groupIndex, groups, hasRows, scrollRef]);

  const { stride } = layout;
  const start = Math.min(count, layout.start);
  const end = Math.min(count, layout.end);
  const indexes = Array.from({ length: end - start }, (_, i) => start + i);
  if (selected >= 0 && selected < count) {
    if (selected < start) indexes.unshift(selected);
    else if (selected >= end) indexes.push(selected);
  }

  return (
    <div
      ref={listRef}
      className="relative [overflow-anchor:none]"
      style={{ height: count * stride }}
    >
      {indexes.map((index) => (
        <div key={index} className="absolute inset-x-1 flex" style={{ top: index * stride }}>
          {renderRow(index)}
        </div>
      ))}
    </div>
  );
}

function CommandResults({
  scrollRef,
  listboxId,
  groups,
  refreshing,
  trigger,
  selectedIndex,
  onApply,
  onDismiss,
  registerItem,
}: CommandResultsProps) {
  if (groups.length === 0) {
    return null;
  }

  const startIndexes = groupStartIndexes(groups);
  return (
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- rows are rich buttons, not native options.
    <div id={listboxId} role="listbox" aria-label="Commands" className="pb-1">
      {groups.map((group, groupIndex) => {
        const startIndex = startIndexes[groupIndex]!;
        const renderRow = (item: ExperimentalComposerCommandSuggestion, itemIndex: number) => (
          <SuggestionRow
            key={typeaheadSuggestionKey(item)}
            listboxId={listboxId}
            index={startIndex + itemIndex}
            selectedIndex={selectedIndex}
            icon={getCommandIcon(item, trigger)}
            primary={item.name}
            trailing={
              item.description === null && item.argumentHint === null ? null : (
                // Space gives way in order: description, argument hint, then the name.
                <span className="flex min-w-0 flex-1 items-center gap-1">
                  {item.description !== null ? (
                    <span className="max-w-max flex-1 truncate text-subtle-foreground">
                      {item.description}
                    </span>
                  ) : null}
                  {item.argumentHint !== null ? (
                    <span className="truncate text-subtle-foreground">{item.argumentHint}</span>
                  ) : null}
                </span>
              )
            }
            title={item.description ?? item.name}
            onApply={() => onApply(item)}
            registerItem={registerItem}
          />
        );
        return (
          <div
            key={group.key}
            // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a listbox groups options with role="group"; a fieldset is for form controls.
            role="group"
            aria-labelledby={`${listboxId}-group-${groupIndex}`}
          >
            <MenuSectionHeader
              id={`${listboxId}-group-${groupIndex}`}
              label={group.label}
              refreshing={groupIndex === 0 && refreshing}
              onDismiss={groupIndex === 0 ? onDismiss : undefined}
            />
            {group.suggestions.length > COMMAND_WINDOW_THRESHOLD ? (
              <WindowedCommandRows
                groups={groups}
                groupIndex={groupIndex}
                selected={selectedIndex - startIndex}
                scrollRef={scrollRef}
                renderRow={(index) => {
                  const item = group.suggestions[index];
                  return item && renderRow(item, index);
                }}
              />
            ) : (
              <div className="flex flex-col px-1">{group.suggestions.map(renderRow)}</div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function typeaheadResultsLength(state: TypeaheadMenuState): number {
  return state.state.kind === "results"
    ? state.state.groups.reduce((count, group) => count + group.suggestions.length, 0)
    : 0;
}

/** What a screen reader hears as the menu's state changes; the composer keeps the live region. */
export function typeaheadAnnouncement(state: TypeaheadMenuState): string {
  const resultsLength = typeaheadResultsLength(state);
  const inner = state.state;
  const noun = state.trigger === "command" ? "command" : "mention";
  if (inner.kind === "loading") return `Searching ${noun}s`;
  if (inner.kind === "error") return `Failed to load ${noun}s`;
  if (inner.kind !== "results") return "";
  if (inner.rest === "loading") return `Searching ${noun}s`;
  if (inner.rest === "error") return `${resultsLength} ${noun}s. Failed to load the rest`;
  if (resultsLength === 0) return `No ${noun}s found`;
  return `${resultsLength} ${resultsLength === 1 ? noun : `${noun}s`}`;
}

function MenuBody({
  scrollRef,
  state,
  selectedIndex,
  listboxId,
  onApply,
  onRetry,
  onDismiss,
  registerItem,
}: MentionMenuProps & {
  scrollRef: CommandResultsProps["scrollRef"];
  registerItem: (index: number, element: HTMLButtonElement | null) => void;
}) {
  const command = state.trigger === "command";
  switch (state.state.kind) {
    case "hint":
      return (
        <MenuStatusRow onDismiss={onDismiss} className="text-muted-foreground">
          Type to search mentions
        </MenuStatusRow>
      );
    case "loading":
      return (
        <>
          <MenuSectionHeader
            label={<Skeleton className="my-0.5 h-3 w-16" />}
            onDismiss={onDismiss}
          />
          <PlaceholderRows count={5} />
        </>
      );
    case "error":
      return <ErrorRow command={command} onRetry={onRetry} onDismiss={onDismiss} />;
  }
  if (state.trigger === "command") {
    return (
      <CommandResults
        scrollRef={scrollRef}
        listboxId={listboxId}
        groups={state.state.groups}
        refreshing={state.state.refreshing}
        trigger={state.char}
        selectedIndex={selectedIndex}
        onApply={onApply}
        registerItem={registerItem}
        onDismiss={onDismiss}
      />
    );
  }
  return (
    <MentionResults
      listboxId={listboxId}
      groups={state.state.groups}
      refreshing={state.state.refreshing}
      selectedIndex={selectedIndex}
      onApply={onApply}
      registerItem={registerItem}
      onDismiss={onDismiss}
    />
  );
}

export function MentionMenu({
  state,
  selectedIndex,
  listboxId,
  onApply,
  onRetry,
  onDismiss,
}: MentionMenuProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const registerItem = useCallback((index: number, element: HTMLButtonElement | null) => {
    itemRefs.current[index] = element;
  }, []);

  const resultsLength = typeaheadResultsLength(state);
  const rest = state.state.kind === "results" ? state.state.rest : undefined;

  useEffect(() => {
    itemRefs.current = itemRefs.current.slice(0, resultsLength);
  }, [resultsLength]);

  // `scrollIntoView` forces a layout of the whole page, and results change on every keystroke.
  // The first row is already in view while the list sits at the top, so scroll only for a
  // later row or a list the user has scrolled; scroll events keep that offset without a read.
  const scrolledRef = useRef(false);
  useEffect(() => {
    if (resultsLength === 0) return;
    if (selectedIndex === 0 && !scrolledRef.current) return;
    itemRefs.current[selectedIndex]?.scrollIntoView({ block: "nearest" });
  }, [resultsLength, selectedIndex]);

  return (
    <div className="@container/mention-menu flex max-h-(--promptbox-typeahead-max-height) flex-col overflow-hidden rounded-md border border-border bg-popover text-popover-foreground">
      <div
        ref={scrollRef}
        data-t3-typeahead-list=""
        // One size from the first state shown to the last: the menu opens above the composer, so
        // any change in its height moved its top edge and every row. The list's own maximum,
        // 192px of rows on desktop and 320px of 44px touch rows, is the size; a short composer
        // still caps it through the outer max height, and fewer rows leave space below them.
        className={cn(
          "h-48 min-h-0 overflow-y-auto pointer-coarse:h-80",
          rest === "error" && "scroll-pb-11",
        )}
        onScroll={(event) => {
          scrolledRef.current = event.currentTarget.scrollTop > 0;
        }}
      >
        <MenuBody
          scrollRef={scrollRef}
          state={state}
          selectedIndex={selectedIndex}
          listboxId={listboxId}
          onApply={onApply}
          onRetry={onRetry}
          onDismiss={onDismiss}
          registerItem={registerItem}
        />
        {rest === "loading" ? <PlaceholderRows count={2} /> : null}
        {rest === "error" ? (
          // At the list's edge it is in view however many rows there are, and moves none of them.
          <div className="sticky bottom-0 bg-popover">
            <ErrorRow command={state.trigger === "command"} onRetry={onRetry} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

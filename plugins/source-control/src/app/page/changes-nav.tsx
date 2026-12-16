/**
 * The Changes nav (board A, left) and the phone list (board D): every
 * Change from every source, by repository and stack, closest to shipping
 * first. Each kind has a fixed height in rem, so a window of rows only
 * needs the size of a single rem, even with large text enabled.
 */
import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { describeProblem, folderName, readAgo, type Problem } from "../../core/change.ts";
import type { ChangeKey } from "../../core/ids.ts";
import {
  lineTone,
  type ChangeRow,
  parseReviewPath,
  type CheckoutProblem,
  type Filter,
  type NavRow,
  type RepoShelf,
} from "../../core/review.ts";
import { cx, shortAge } from "../format.ts";
import { Chips } from "../status.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { GitHubAvatar } from "../review-ui.tsx";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Input } from "@bb-plugins/ui/input";
import { Item } from "@bb-plugins/ui/item";
import { Separator } from "@bb-plugins/ui/separator";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import { useEscapeLayer } from "../escape.ts";
import { INLINE_HIT_CLASS, RETRY_ROW_CLASS, RelativeAge, RetryButton, TEXT_LINK } from "../ui.tsx";
import {
  BulkBar,
  RowCheck,
  useBulkSelection,
  CHANGES_LIST_SCOPE,
  useLongPress,
  useSelectionKeys,
  type BulkSelection,
} from "./bulk-bar.tsx";
import { useGo, useNow } from "./hooks.ts";
import { Chevron, HostIcon, StackIcon, StateIcon } from "./icons.tsx";
import {
  chooseAccount,
  chooseFilter,
  resumeHost,
  stopHost,
  useAccountChoice,
  useChangeSources,
  useFilter,
  useMergedChanges,
  type ChangeSources,
  type SourceState,
} from "./sources.ts";
import { useListWindow, WINDOW_AFTER } from "./use-window.ts";

export type Variant = "nav" | "phone";

// ── Flat items ─────────────────────────────────────────────────────────

export type Item =
  | { kind: "shelf"; key: string; repo: string; first: boolean }
  | { kind: "stack"; key: string; size: number }
  | { kind: "row"; key: ChangeKey; row: NavRow; place: "single" | "stacked" | "stackEnd" };

/** Each height includes its gap, in CSS pixels at the default root font size. */
export function itemSize(item: Item): number {
  if (item.kind === "shelf") return item.first ? 28 : 36;
  if (item.kind === "stack") return 33;
  if (item.place === "stacked") return 56;
  if (item.place === "stackEnd") return 65;
  return 60;
}

/** Only the virtualizer needs pixels. Normal lists size directly in rem. */
function useRowMetrics(items: readonly Item[]) {
  const [rem, setRem] = useState(16);
  const remBox = useRef<HTMLSpanElement>(null);
  const windowed = items.length > WINDOW_AFTER;
  useLayoutEffect(() => {
    const element = remBox.current;
    if (!windowed || !element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry && entry.contentRect.width > 0) setRem(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [windowed]);
  // TanStack rebuilds its offsets when the item key function changes. Keep it
  // paired with the estimate so a text resize also invalidates the old offsets.
  return useMemo(
    () => ({
      remBox,
      sizeOf: (index: number) => (itemSize(items[index]!) * rem) / 16,
      keyOf: (index: number) => items[index]!.key,
    }),
    [items, rem],
  );
}

export function flatten(shelves: readonly RepoShelf[]): Item[] {
  const items: Item[] = [];
  shelves.forEach((shelf, index) => {
    items.push({ kind: "shelf", key: `shelf:${shelf.repo}`, repo: shelf.repo, first: index === 0 });
    for (const group of shelf.groups) {
      if ("rows" in group) {
        items.push({ kind: "stack", key: `stack:${group.id}`, size: group.rows.length });
        group.rows.forEach((row, at) =>
          items.push({
            kind: "row",
            key: row.key,
            row,
            place: at === group.rows.length - 1 ? "stackEnd" : "stacked",
          }),
        );
      } else items.push({ kind: "row", key: group.key, row: group, place: "single" });
    }
  });
  return items;
}

// ── Account colours ────────────────────────────────────────────────────

const ACCOUNT_DOTS = ["bg-primary", "bg-warning", "bg-success", "bg-(--pr-merged)"] as const;

function useAccountDots(sources: ChangeSources["sources"]): ReadonlyMap<string, string> {
  const accounts = sources?.accounts;
  return useMemo(
    () =>
      new Map(
        (accounts ?? []).map((account, index) => [
          account.login.toLowerCase(),
          ACCOUNT_DOTS[index % ACCOUNT_DOTS.length]!,
        ]),
      ),
    [accounts],
  );
}

// ── Rows ───────────────────────────────────────────────────────────────

const LINE_TONE = {
  neutral: "text-muted-foreground",
  warning: "text-warning",
  error: "text-destructive-text",
  success: "text-success-foreground",
  merged: "text-(--pr-merged)",
} as const;

/** The narrowest a host chip draws: its icon alone, between the chip's padding. */
const HOST_CHIP_MIN = "min-w-7.5";

function HostChip({ name, phone }: { name: string; phone: boolean }) {
  return (
    // Squeezed, the name truncates and then goes: the icon keeps its place at the start, where
    // centred content that overflowed would push it off the chip's middle.
    <Badge
      variant={phone ? "secondary" : "outline"}
      // The name on hover, once the chip has squeezed down to its icon.
      title={name}
      data-testid="sc-host-chip"
      className={cx(
        "h-5 justify-start gap-1 rounded-full px-2 py-0",
        HOST_CHIP_MIN,
        phone && "max-w-1/3 shrink-[3]",
      )}
    >
      <HostIcon />
      <span
        className={cx(
          "max-w-32 truncate leading-4 text-muted-foreground",
          phone ? "text-xs" : "text-[11px] font-medium",
        )}
      >
        {name}
      </span>
    </Badge>
  );
}

/** The pull request's number, if it has one. */
function RowNumber({ number, className }: { number: number | null; className: string }) {
  if (number === null) return null;
  return (
    <span className={cx("shrink-0 text-xs text-(--tertiary-foreground)", className)}>
      #{number}
    </span>
  );
}

/** The state icon gives way to the checkbox on hover and focus, and while anything is selected. */
const ICON_SLOT = {
  true: "invisible",
  false: "group-has-[:focus-visible]/row:invisible group-hover/row:invisible",
} as const;
const ROW_CHECK = {
  true: "opacity-100",
  false:
    "opacity-0 group-has-[:focus-visible]/row:opacity-100 group-hover/row:opacity-100 focus-visible:opacity-100",
} as const;

/** Shift- and Cmd/Ctrl-click check a row, as in Linear's lists; Select mode makes a tap check it. */
function rowClick(
  event: MouseEvent,
  key: ChangeKey,
  tapChecks: boolean,
  onCheck: (key: ChangeKey, shift: boolean) => void,
  onSelect: (key: ChangeKey) => void,
) {
  if (event.shiftKey || event.metaKey || event.ctrlKey || tapChecks) {
    event.preventDefault();
    onCheck(key, event.shiftKey);
  } else onSelect(key);
}

/** One Change. Memoized on its row object, which keeps its identity while it is unchanged. */
const ChangeRowView = memo(function ChangeRowView({
  row,
  selected,
  checked,
  selecting,
  tapChecks,
  variant,
  hostNames,
  dots,
  onSelect,
  onCheck,
  onKey,
  onPress,
}: {
  row: NavRow;
  selected: boolean;
  /** In the bulk selection. */
  checked: boolean;
  /** Every row shows its checkbox, as once anything is selected. */
  selecting: boolean;
  /** A touch list's Select mode: a tap checks the row instead of opening it. */
  tapChecks: boolean;
  variant: Variant;
  hostNames: ReadonlyMap<string, string>;
  dots: ReadonlyMap<string, string>;
  onSelect: (key: ChangeKey) => void;
  onCheck: (key: ChangeKey, shift: boolean) => void;
  onKey: (event: KeyboardEvent<HTMLElement>, key: ChangeKey) => void;
  /** A long press on a touch screen: Select turns on with this row checked. */
  onPress: (key: ChangeKey) => void;
}) {
  const phone = variant === "phone";
  const longPress = useLongPress(row.key, onPress);
  const hosts = row.hosts.map((id) => hostNames.get(id) ?? id);
  const tone = lineTone(row);
  const author = row.author ? (
    <>
      {phone ? null : (
        <GitHubAvatar
          login={row.author}
          className="size-3.5"
          fallbackClassName={dots.get(row.author.toLowerCase()) ?? "bg-(--tertiary-foreground)"}
        />
      )}
      <span
        className="min-w-0 truncate text-xs leading-4 text-(--tertiary-foreground)"
        title={row.author}
      >
        {row.author}
      </span>
    </>
  ) : null;
  const onClick = (event: MouseEvent) => rowClick(event, row.key, tapChecks, onCheck, onSelect);
  return (
    // The checkbox sits beside the row's button, over its state icon, which it stands in for on
    // hover and while anything is selected.
    <div className="group/row relative h-14 min-w-0">
      {/* The window sizes this row at 56px under any pointer: h-14 holds above the row's 44px coarse minimum. */}
      <Item
        asChild
        size="row"
        className={cx(
          "h-14 min-w-0 cursor-pointer flex-col justify-center gap-1 pointer-coarse:select-none pointer-coarse:[-webkit-touch-callout:none]",
          checked && "bg-state-active hover:bg-state-active",
        )}
      >
        <button
          type="button"
          data-testid="sc-nav-row"
          data-key={row.key}
          data-checked={checked ? "" : undefined}
          aria-current={selected ? "page" : undefined}
          onClick={onClick}
          onKeyDown={(event) => onKey(event, row.key)}
          {...longPress}
        >
          <span className="flex w-full min-w-0 shrink-0 items-start gap-2">
            <span
              className={cx(
                "flex h-5 w-4 shrink-0 items-center justify-center",
                ICON_SLOT[`${selecting}`],
              )}
            >
              <StateIcon state={row.state} phone={phone} />
            </span>
            {/* A phone gives the title the whole width; its number moves to the line below. */}
            {phone ? null : <RowNumber number={row.number} className="leading-5" />}
            <span
              title={row.title}
              className="min-w-0 flex-1 truncate text-[13px] leading-5 font-semibold text-foreground"
            >
              {row.title}
            </span>
            {row.updatedAt ? (
              <span className="shrink-0 text-xs leading-5 tabular-nums text-(--tertiary-foreground)">
                <RelativeAge render={(now) => shortAge(row.updatedAt!, now)} />
              </span>
            ) : null}
          </span>
          {/* Two 20px lines and the gap sit centred in the 56px row, 4px short of filling it: a squeezed line would clip its chips' borders. */}
          <span className="flex h-5 w-full min-w-0 shrink-0 items-center gap-2 overflow-hidden ps-6">
            {phone ? (
              <>
                <RowNumber number={row.number} className="leading-4" />
                <span
                  className={cx("min-w-0 shrink truncate text-xs leading-4", LINE_TONE[tone])}
                  title={row.line}
                >
                  {row.line}
                </span>
                {author}
                {hosts.map((name) => (
                  <HostChip key={name} name={name} phone />
                ))}
              </>
            ) : (
              <>
                {author}
                <span className="flex h-5 min-w-0 shrink overflow-hidden">
                  <Chips chips={row.chips} />
                </span>
                {hosts.length > 0 ? (
                  // Status chips keep their room. The first host chip truncates down to its icon; another
                  // that no longer fits wraps out of sight whole.
                  <span
                    className={cx(
                      "flex h-5 shrink-[100] flex-wrap gap-2 overflow-hidden",
                      HOST_CHIP_MIN,
                    )}
                  >
                    {hosts.map((name) => (
                      <HostChip key={name} name={name} phone={false} />
                    ))}
                  </span>
                ) : null}
              </>
            )}
          </span>
        </button>
      </Item>
      {/* Centred on the first line's state icon: (56px − two 20px lines − 4px) / 2 + 2px. */}
      <RowCheck
        rowKey={row.key}
        checked={checked}
        selecting={selecting}
        label={`Select ${row.number !== null ? `#${row.number} ` : ""}${row.title}`}
        onCheck={onCheck}
        onKey={onKey}
        className={cx("absolute top-2 left-2", ROW_CHECK[`${selecting}`])}
      />
    </div>
  );
});

type ItemProps = {
  item: Item;
  selected: boolean;
  checked: boolean;
  selecting: boolean;
  tapChecks: boolean;
  variant: Variant;
  hostNames: ReadonlyMap<string, string>;
  dots: ReadonlyMap<string, string>;
  onSelect: (key: ChangeKey) => void;
  onCheck: (key: ChangeKey, shift: boolean) => void;
  onKey: (event: KeyboardEvent<HTMLElement>, key: ChangeKey) => void;
  onPress: (key: ChangeKey) => void;
};

const ItemView = memo(function ItemView({ item, ...props }: ItemProps) {
  if (item.kind === "shelf")
    return (
      <div
        className={cx("flex h-full items-center gap-2 px-2 pb-1", item.first ? "pt-2" : "pt-4")}
        role="presentation"
      >
        <h3
          title={item.repo}
          className="m-0 min-w-0 truncate text-[11px] leading-4 font-medium text-(--tertiary-foreground)"
        >
          {item.repo}
        </h3>
        <Separator className="min-w-4 flex-1" />
      </div>
    );
  if (item.kind === "stack")
    return (
      <div className="h-full rounded-t-lg border border-b-0 border-solid border-border-hairline px-1 pt-1">
        <div className="flex items-center gap-2 px-2 pt-2 pb-1">
          <StackIcon />
          <span className="truncate text-[11px] leading-4 text-(--tertiary-foreground)">
            Stack of {item.size} · merges bottom first
          </span>
        </div>
      </div>
    );
  const row = <ChangeRowView row={item.row} {...props} />;
  if (item.place === "single") return <div className="h-full pb-1">{row}</div>;
  if (item.place === "stacked")
    return (
      <div className="h-full border-x border-y-0 border-solid border-border-hairline px-1">
        {row}
      </div>
    );
  return (
    <div className="h-full pb-1">
      <div className="rounded-b-lg border border-t-0 border-solid border-border-hairline px-1 pb-1">
        {row}
      </div>
    </div>
  );
});

// ── Header: account picker and filters ─────────────────────────────────

function AccountPicker({
  sources,
  variant,
}: {
  sources: ChangeSources["sources"];
  variant: Variant;
}) {
  const choice = useAccountChoice();
  const phone = variant === "phone";
  if (sources === undefined) {
    return phone ? null : <Skeleton className="h-6 w-28 self-start rounded-md" aria-hidden />;
  }
  const accounts = sources.accounts;
  if (accounts.length === 0) return null;
  const chosen = accounts.find((account) => account.login === choice);
  const label = chosen ? chosen.login : accounts.length === 1 ? accounts[0]!.login : "All accounts";
  const dots = (chosen ? [chosen] : accounts).slice(0, 3);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant={phone ? "ghost" : "outline"}
          size="sm"
          disabled={accounts.length < 2}
          data-testid="sc-account-picker"
          className={cx(
            "min-w-0 gap-2 font-normal text-muted-foreground",
            phone
              ? "h-8 min-w-11 shrink px-1 text-[14px] leading-5 max-md:pointer-coarse:h-11"
              : "h-6 shrink-0 self-start px-2 text-xs leading-4 max-md:pointer-coarse:h-11",
          )}
        >
          {phone ? null : (
            <span className="flex" aria-hidden>
              {dots.map((account) => (
                <GitHubAvatar
                  key={account.login}
                  login={account.login}
                  className="-ms-1 size-3.5 ring-1 ring-popover first:ms-0"
                  fallbackClassName={ACCOUNT_DOTS[accounts.indexOf(account) % ACCOUNT_DOTS.length]}
                />
              ))}
            </span>
          )}
          <span className="max-w-36 truncate" title={label}>
            {label}
          </span>
          {accounts.length > 1 ? <Chevron /> : null}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={phone ? "end" : "start"} className="min-w-44">
        <DropdownMenuRadioGroup
          value={chosen?.login ?? ALL_ACCOUNTS}
          onValueChange={(value) => chooseAccount(value === ALL_ACCOUNTS ? null : value)}
        >
          <DropdownMenuRadioItem value={ALL_ACCOUNTS}>All accounts</DropdownMenuRadioItem>
          {accounts.map((account) => (
            <DropdownMenuRadioItem key={account.login} value={account.login}>
              {account.login}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The radio value for "All accounts": no GitHub login starts with a space. */
const ALL_ACCOUNTS = " all";

const FILTERS: readonly { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "mine", label: "Mine" },
  { id: "asked", label: "Asked" },
];

function Filters({ counts, variant }: { counts: Record<Filter, number>; variant: Variant }) {
  const filter = useFilter();
  const phone = variant === "phone";
  return (
    <ToggleGroup
      type="single"
      aria-label="Show"
      value={filter}
      // A single group reports "" when its pressed item is pressed again: one filter stays chosen.
      onValueChange={(next) => {
        if (next) chooseFilter(next);
      }}
      className={cx(
        "flex w-full min-w-0 gap-0 bg-surface-raised p-1",
        phone ? "rounded-lg" : "rounded-md",
      )}
    >
      {FILTERS.map((option) => {
        return (
          <ToggleGroupItem
            key={option.id}
            value={option.id}
            data-testid={`sc-filter-${option.id}`}
            className={cx(
              // No overflow clip here: it would cut the kit's 44px tap area; the label truncates instead.
              "h-auto min-w-0 flex-1",
              phone
                ? "rounded-md py-2 text-[14px] leading-5"
                : "rounded-sm px-1 py-1 text-xs leading-4",
              // The nav variant also fills the phone's sidebar sheet, where a finger needs more room.
              !phone && "max-md:pointer-coarse:py-2",
              "max-md:min-h-11 pointer-coarse:min-h-11",
              "data-[state=on]:font-semibold",
            )}
          >
            <span className="min-w-0 truncate" title={option.label}>
              {option.label}
            </span>{" "}
            <span className="shrink-0 tabular-nums">{counts[option.id].toLocaleString()}</span>
          </ToggleGroupItem>
        );
      })}
    </ToggleGroup>
  );
}

// ── Footer: sources still reading or in trouble ────────────────────────

type ProblemLine = { problem: string; label: string; failed: boolean };

/** "read 3 min ago" for the line's age, or nothing when it is under a minute and `quiet`. */
function ageOf(at: number | null, now: number, quiet: boolean): string | null {
  if (at === null || (quiet && now - at < 60_000)) return null;
  return readAgo(at, now).toLowerCase();
}

/** One footer line: what is wrong first, then its age, then which checkout, so truncation drops the name last. */
const line = (...parts: (string | null)[]) => parts.filter(Boolean).join(" · ");

/** A source whose own read is in trouble: offline, or not refreshed since `at`. */
function sourceProblemLine(
  where: string,
  problem: Problem,
  at: number | null,
  now: number,
): ProblemLine {
  const offline = problem.kind === "host-offline";
  const label =
    at === null && !offline
      ? `Couldn't read ${where}`
      : line(`${where} ${offline ? "offline" : "not refreshed"}`, ageOf(at, now, false));
  return { problem: describeProblem(problem), label, failed: at === null };
}

/** How a checkout's problem reads in the footer. */
type CheckoutState = "slow" | "not refreshed" | "couldn't read";
/** Failures first: what a narrow nav cuts off is the end of the line. */
const STATE_ORDER: readonly CheckoutState[] = ["couldn't read", "slow", "not refreshed"];

function checkoutState(checkout: CheckoutProblem): CheckoutState {
  if (checkout.problem.kind === "host-slow") return "slow";
  return checkout.at === null ? "couldn't read" : "not refreshed";
}

/**
 * A connected host whose problems are some checkouts' own, worded like the
 * host's own line: `Dev PC slow · read 3 min ago · rampage-client`. Checkouts
 * in different states are counted, `Dev PC · 1 slow, 1 couldn't read`, so a
 * failure shows without hovering, in the failure's tone; the counts already
 * say how many checkouts, and the line must fit the nav's width. The
 * age shows only when every checkout named has a read; the full problems,
 * each with its checkout, wait in the tooltip.
 */
function checkoutsProblemLine(
  where: string,
  checkouts: readonly CheckoutProblem[],
  now: number,
): ProblemLine {
  const which =
    checkouts.length === 1 ? folderName(checkouts[0]!.path) : `${checkouts.length} checkouts`;
  const states = checkouts.map(checkoutState);
  const kinds = STATE_ORDER.filter((state) => states.includes(state));
  const failed = kinds.includes("couldn't read");
  const read = checkouts.flatMap((each) => (each.at === null ? [] : [each.at]));
  const at = read.length === checkouts.length ? Math.min(...read) : null;
  const problem = checkouts
    .map((each) =>
      checkouts.length === 1
        ? describeProblem(each.problem)
        : `${folderName(each.path)}: ${describeProblem(each.problem)}`,
    )
    .join(" ");
  if (kinds.length > 1) {
    const counts = kinds.map(
      (kind) => `${states.filter((state) => state === kind).length} ${kind}`,
    );
    return { problem, label: line(where, counts.join(", ")), failed };
  }
  const only = kinds[0]!;
  if (only === "couldn't read")
    return { problem, label: line(`Couldn't read ${where}`, which), failed };
  const age =
    at !== null ? ageOf(at, now, only === "slow") : read.length === 0 ? "not read yet" : null;
  return { problem, label: line(`${where} ${only}`, age, which), failed };
}

function SourceProblemItem({
  state,
  where,
  sources,
}: {
  state: Exclude<SourceState, { status: "pending" }>;
  where: string;
  sources: ChangeSources;
}) {
  const now = useNow();
  // One line per source: the full problem waits in the tooltip, so two
  // sleeping hosts don't push three-line paragraphs over the list.
  const { problem, label, failed } = state.problem
    ? sourceProblemLine(where, state.problem, state.status === "stale" ? state.at : null, now)
    : checkoutsProblemLine(where, state.checkouts, now);
  const retry = () =>
    state.kind === "host" ? sources.refetchHost(state.id) : sources.refetchAccount(state.id);

  return (
    <Item
      asChild
      size="row"
      className={cx("min-w-0", RETRY_ROW_CLASS)}
      data-testid="sc-source-problem"
      data-source={state.id}
    >
      <li>
        <span
          aria-hidden
          className={cx("size-1.5 shrink-0 rounded-full", failed ? "bg-destructive" : "bg-warning")}
        />
        <span
          title={problem || undefined}
          className="min-w-0 flex-1 truncate text-xs leading-4 text-(--tertiary-foreground)"
        >
          {label}
          {problem ? <span className="sr-only">. {problem}</span> : null}
        </span>
        <RetryButton
          pending={state.kind === "host" && sources.retrying.has(state.id)}
          onClick={retry}
        />
      </li>
    </Item>
  );
}

function SourceLine({ state, sources }: { state: SourceState; sources: ChangeSources }) {
  const where = state.kind === "host" ? state.name : `GitHub (${state.name})`;
  if (state.status === "pending")
    return (
      <Item
        asChild
        size="row"
        className={cx("min-w-0", RETRY_ROW_CLASS)}
        data-testid="sc-source-pending"
        data-source={state.id}
      >
        <li>
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
          <span className="min-w-0 flex-1 truncate text-xs leading-4 text-(--tertiary-foreground)">
            Still reading {where}
          </span>
          {state.kind === "host" ? (
            <Button
              variant="link"
              size="sm"
              onClick={() => stopHost(state.id)}
              className={cx(TEXT_LINK, "relative", INLINE_HIT_CLASS)}
            >
              Stop
            </Button>
          ) : null}
        </li>
      </Item>
    );
  return <SourceProblemItem state={state} where={where} sources={sources} />;
}

/** Whether the list ends in a footer naming sources that are not ready or not read. */
function hasSourcesFooter(sources: ChangeSources): boolean {
  return sources.stopped.length > 0 || sources.states.some((state) => state.status !== "ready");
}

function SourcesFooter({
  sources,
  phone,
  drawer,
}: {
  sources: ChangeSources;
  phone: boolean;
  drawer: boolean;
}) {
  const shown = sources.states.filter((state) => state.status !== "ready");
  if (!hasSourcesFooter(sources)) return null;
  return (
    // Below the list, on that surface's ground: pinned to the bottom of bb's scrolling sidebar,
    // or the nav's last row where the nav scrolls its own list. On a phone under bb Monokai that
    // bottom is the home indicator's strip: the footer runs through it to the screen's edge and
    // pads its lines clear of the indicator.
    <ul
      className={cx(
        "m-0 flex shrink-0 list-none flex-col border-t border-solid border-border-hairline px-2 pt-2",
        phone
          ? "bg-background pb-[calc(0.5rem+var(--plugin-page-bottom-inset,0px))]"
          : drawer
            ? "bg-sidebar pb-[calc(0.5rem+var(--sidebar-list-bottom-inset,0px))]"
            : "sticky bottom-0 bg-sidebar pb-2",
      )}
    >
      {shown.map((state) => (
        <SourceLine key={`${state.kind}:${state.id}`} state={state} sources={sources} />
      ))}
      {sources.stopped.map((host) => (
        <Item asChild size="row" className={cx("min-w-0", RETRY_ROW_CLASS)} key={host.hostId}>
          <li>
            <span
              aria-hidden
              className="size-1.5 shrink-0 rounded-full bg-(--tertiary-foreground)"
            />
            <span className="min-w-0 flex-1 truncate text-xs leading-4 text-(--tertiary-foreground)">
              Not reading {host.name}
            </span>
            <Button
              variant="link"
              size="sm"
              onClick={() => resumeHost(host.hostId)}
              className={cx(TEXT_LINK, "relative", INLINE_HIT_CLASS)}
            >
              Read again
            </Button>
          </li>
        </Item>
      ))}
    </ul>
  );
}

// ── The list ───────────────────────────────────────────────────────────

function LoadingRows() {
  return (
    <div aria-busy="true" aria-label="Reading changes" className="flex flex-col gap-1 px-2 pt-2">
      <Skeleton className="mx-2 my-2 h-3 w-32" />
      {[0, 1, 2, 3].map((index) => (
        <div key={index} className="flex h-14 flex-col gap-2 p-2">
          <div className="flex items-center gap-2">
            <Skeleton className="size-3.5" />
            <Skeleton className={cx("h-3 max-w-full", ["w-48", "w-36", "w-52", "w-40"][index]!)} />
          </div>
          <Skeleton className="ms-6 h-3 w-28" />
        </div>
      ))}
    </div>
  );
}

function EmptyText({ children }: { children: string }) {
  return (
    // EmptyState takes no testid: the wrapper carries it.
    <div data-testid="sc-nav-empty">
      <EmptyState className="mx-4 py-6" messageClassName="m-0" message={children} />
    </div>
  );
}

const FILTER_EMPTY: Record<Filter, string> = {
  all: "No changes. Open pull requests and checkout branches appear here.",
  mine: "None of these changes are yours.",
  asked: "No one has asked you to review a change.",
};

/** What the list says instead of rows, or null when it has rows to show. */
function notListing(sources: ChangeSources, count: number, filter: Filter) {
  const page = sources.sources;
  if (!page) {
    if (!sources.sourcesError) return <LoadingRows />;
    return (
      <EmptyState
        className="mx-4 my-6"
        messageClassName="m-0"
        message={`Couldn't ask the bb server what to list. ${sources.sourcesError}`}
      />
    );
  }
  if (page.hosts.length === 0 && page.accounts.length === 0)
    return (
      <EmptyText>
        Nothing to list yet. Changes appear here once a thread has a checkout, or once the bb server
        or a connected host has a signed-in GitHub CLI.
      </EmptyText>
    );
  if (count > 0) return null;
  if (sources.states.some((state) => state.status === "pending")) return <LoadingRows />;
  return <EmptyText>{FILTER_EMPTY[filter]}</EmptyText>;
}

/** Every item in flow, or past 50 only the window's, placed by offset. */
function ListItems({
  items,
  win,
  render,
}: {
  items: readonly Item[];
  win: ReturnType<typeof useListWindow>;
  render: (item: Item) => ReactNode;
}) {
  if (!win.items)
    return (
      <div className="px-2">
        {items.map((item) => (
          <div key={item.key} style={{ height: `${itemSize(item) / 16}rem` }}>
            {render(item)}
          </div>
        ))}
      </div>
    );
  return (
    <div className="relative px-2" style={{ height: win.total }}>
      {win.items.map((virtual) => {
        const item = items[virtual.index]!;
        return (
          <div
            key={item.key}
            data-index={virtual.index}
            className="absolute top-0 right-2 left-2"
            style={{
              height: virtual.size,
              transform: `translateY(${virtual.start - win.margin}px)`,
            }}
          >
            {render(item)}
          </div>
        );
      })}
    </div>
  );
}

function matchesRow(row: NavRow, needle: string, repoMatches: boolean): boolean {
  return (
    repoMatches ||
    row.title.toLowerCase().includes(needle) ||
    row.branch.toLowerCase().includes(needle) ||
    (row.number !== null && `#${row.number}`.includes(needle)) ||
    (row.author?.toLowerCase().includes(needle) ?? false)
  );
}

function filterShelves(shelves: readonly RepoShelf[], needle: string): readonly RepoShelf[] {
  if (needle === "") return shelves;
  const out: RepoShelf[] = [];
  for (const shelf of shelves) {
    const repoMatches = shelf.repo.toLowerCase().includes(needle);
    const groups: RepoShelf["groups"][number][] = [];
    for (const group of shelf.groups) {
      if ("rows" in group) {
        const rows = group.rows.filter((row) => matchesRow(row, needle, repoMatches));
        if (rows.length > 0) groups.push({ ...group, rows });
      } else if (matchesRow(group, needle, repoMatches)) {
        groups.push(group);
      }
    }
    if (groups.length > 0) out.push({ ...shelf, groups });
  }
  return out;
}

/**
 * The list's own scroll, and the bottom inset nothing below it keeps clear
 * when no sources footer does.
 */
function scrollAreaClass(phone: boolean, drawer: boolean, footer: boolean): string {
  return cx(
    "min-h-0 flex-1",
    (phone || drawer) &&
      "overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
    phone &&
      !footer &&
      "pb-[max(0.75rem,var(--plugin-page-bottom-inset,env(safe-area-inset-bottom,0px)))]",
    drawer && !footer && "pb-[var(--sidebar-list-bottom-inset,0px)]",
  );
}

/** The bar's own clearance of the home indicator where no footer ends the list. */
const PHONE_BAR_INSET =
  "pb-[max(0.75rem,var(--plugin-page-bottom-inset,env(safe-area-inset-bottom,0px)))]";
const DRAWER_BAR_INSET = "pb-[calc(0.5rem+var(--sidebar-list-bottom-inset,0px))]";

/**
 * The list's selection: ranges follow the rows shown. A filter or search only
 * hides a selected Change; it drops out once no source lists it at all.
 */
function useNavSelection(
  items: readonly Item[],
  rowSets: readonly (readonly ChangeRow[])[],
): BulkSelection {
  const order = useMemo(
    () => items.flatMap((item) => (item.kind === "row" ? [item.key] : [])),
    [items],
  );
  const present = useMemo(() => {
    const keys = new Set<ChangeKey>();
    for (const set of rowSets) for (const row of set) keys.add(row.key);
    return keys;
  }, [rowSets]);
  return useBulkSelection(order, present, CHANGES_LIST_SCOPE);
}

/**
 * The bulk bar and the sources footer. The bar rides the bottom of bb's scrolling sidebar above
 * the footer, or, where the nav scrolls its own list, takes the row between the list and the
 * footer, clear of the home indicator when no footer is.
 */
function ListEnd({
  selection,
  sources,
  phone,
  drawer,
}: {
  selection: BulkSelection;
  sources: ChangeSources;
  phone: boolean;
  drawer: boolean;
}) {
  const footer = <SourcesFooter sources={sources} phone={phone} drawer={drawer} />;
  if (!selection.open) return footer;
  let inset = "pb-3";
  if (hasSourcesFooter(sources)) inset = "pb-2";
  else if (phone) inset = PHONE_BAR_INSET;
  else if (drawer) inset = DRAWER_BAR_INSET;
  return (
    <div className={cx("z-10 flex shrink-0 flex-col", !(phone || drawer) && "sticky bottom-0")}>
      <BulkBar
        selection={selection}
        variant="float"
        scope={CHANGES_LIST_SCOPE}
        className={cx("pointer-events-none px-2 pt-2", inset)}
      />
      {footer}
    </div>
  );
}

/** Select on a touch list, where no pointer hovers a row to show its checkbox. */
function SelectToggle({ selection, variant }: { selection: BulkSelection; variant: Variant }) {
  const phone = variant === "phone";
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      data-testid="sc-select-toggle"
      aria-pressed={selection.selecting}
      onClick={() => (selection.selecting ? selection.clear() : selection.setMode(true))}
      className={cx(
        "shrink-0 font-normal text-muted-foreground aria-pressed:bg-transparent",
        phone
          ? "h-11 px-2 text-[14px] leading-5"
          : "hidden h-11 px-2 text-xs leading-4 pointer-coarse:inline-flex",
      )}
    >
      {selection.selecting ? "Done" : "Select"}
    </Button>
  );
}

/**
 * `drawer`: the nav fills a phone drawer's sidebar column (useSidebarColumnFill) and scrolls its
 * own list, so the footer ends the column at the screen's edge instead of floating above the
 * home indicator's strip that bb Monokai pads the column's end with.
 */
export function ChangesList({
  subPath,
  variant,
  drawer = false,
}: {
  subPath: string;
  variant: Variant;
  drawer?: boolean;
}) {
  const selectedKey = useMemo(() => parseReviewPath(subPath).key, [subPath]);
  const sources = useChangeSources();
  const footer = hasSourcesFooter(sources);
  const filter = useFilter();
  const merged = useMergedChanges(sources.rowSets, filter);
  const [search, setSearch] = useState("");
  const needle = search.trim().toLowerCase();
  const filteredShelves = useMemo(
    () => filterShelves(merged.shelves, needle),
    [merged.shelves, needle],
  );
  const items = useMemo(() => flatten(filteredShelves), [filteredShelves]);
  const hosts = sources.sources?.hosts;
  const hostNames = useMemo(
    () => new Map((hosts ?? []).map((host) => [host.hostId, host.name])),
    [hosts],
  );
  const dots = useAccountDots(sources.sources);
  const go = useGo();
  const onSelect = useCallback((key: ChangeKey) => go({ key }), [go]);
  const [list, setList] = useState<HTMLDivElement | null>(null);
  const phone = variant === "phone";
  const { sizeOf, keyOf, remBox } = useRowMetrics(items);
  const win = useListWindow({ count: items.length, sizeOf, keyOf, list });
  const selection = useNavSelection(items, sources.rowSets);
  const nav = useRef<HTMLElement>(null);
  useEscapeLayer(nav, selection.clear, { open: selection.selecting });
  const onRowKey = useSelectionKeys(selection);

  const render = (item: Item) => (
    <ItemView
      item={item}
      selected={item.kind === "row" && item.key === selectedKey}
      checked={item.kind === "row" && selection.selected.has(item.key)}
      selecting={selection.selecting}
      tapChecks={selection.mode}
      variant={variant}
      hostNames={hostNames}
      dots={dots}
      onSelect={onSelect}
      onCheck={selection.check}
      onKey={onRowKey}
      onPress={selection.press}
    />
  );

  const body =
    needle !== "" && items.length === 0 ? (
      <EmptyState message={`No changes match "${search.trim()}".`} className="px-4 py-8" />
    ) : (
      (notListing(sources, items.length, filter) ?? (
        <ListItems items={items} win={win} render={render} />
      ))
    );

  return (
    <nav
      ref={nav}
      data-bb-plugin="source-control"
      data-testid="sc-changes-nav"
      aria-label="Changes"
      className="@container flex h-full min-h-0 min-w-0 flex-col text-foreground"
    >
      <div
        className={cx(
          "flex shrink-0 flex-col gap-3",
          // bb scrolls the sidebar; the head stays above the list as board A draws it.
          phone ? "px-5 pt-2 pb-3" : "sticky top-0 z-10 bg-sidebar px-4 pt-4 pb-3",
        )}
      >
        {phone ? (
          <div className="flex items-center justify-between gap-2">
            <h2 className="m-0 text-[28px] leading-8.5 font-bold tracking-[-0.02em] text-foreground">
              Changes
            </h2>
            <div className="flex min-w-0 flex-1 items-center justify-end gap-1">
              <AccountPicker sources={sources.sources} variant={variant} />
              <SelectToggle selection={selection} variant={variant} />
            </div>
          </div>
        ) : (
          // The picker can disappear while Select is hidden on fine pointers.
          <div className="flex min-h-6 min-w-0 items-center justify-between gap-2">
            <AccountPicker sources={sources.sources} variant={variant} />
            <SelectToggle selection={selection} variant={variant} />
          </div>
        )}
        <Filters counts={merged.counts} variant={variant} />
        {/* Keep filtering available as hosts report in, including while the
            sixth change is pending and when a filter narrows the list. */}
        {phone ? (
          <Input
            type="search"
            aria-label="Filter changes"
            placeholder="Filter by title, repo, branch, or #PR"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="w-full"
          />
        ) : null}
      </div>
      {/* bb's sidebar scrolls this list; on a phone page, and in a phone drawer that the nav
          fills, nothing above it does, so it scrolls itself. The window follows `list`'s nearest
          scrolling ancestor, so the ref sits inside. */}
      <div
        data-testid="sc-nav-scroll"
        className={scrollAreaClass(phone, drawer, footer || selection.open)}
      >
        <div ref={setList} className="pb-2">
          {items.length > WINDOW_AFTER && (
            <span aria-hidden="true" ref={remBox} className="invisible absolute h-0 w-4" />
          )}
          {body}
        </div>
      </div>
      <ListEnd selection={selection} sources={sources} phone={phone} drawer={drawer} />
    </nav>
  );
}

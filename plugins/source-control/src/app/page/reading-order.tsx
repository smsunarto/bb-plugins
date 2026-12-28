/**
 * The guide's reading order, floating over the Overview: one short line per
 * step in the column's left margin, the step being read drawn darker. Hovering
 * it, pressing it or Enter opens the full list beside it. It takes no width
 * from the column, and the margin it sits in holds no text or code.
 */
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type PointerEvent,
  type SetStateAction,
} from "react";
import { Badge } from "@bb-plugins/ui/badge";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { Icon } from "@bb-plugins/ui/icon";
import { Item } from "@bb-plugins/ui/item";
import { Popover, PopoverContent, PopoverTrigger } from "@bb-plugins/ui/popover";
import type { ResolvedGroup, ResolvedGuide } from "../../core/guide.ts";
import type { ReviewItem } from "../../core/items.ts";
import { cx, plural } from "../format.ts";
import type { Reading } from "./files-view.tsx";

/** With fewer steps the column's own headings say it all. */
export const FEWEST_STEPS = 3;

/** How long the pointer rests on the lines before the list opens, and may leave it before it closes. */
const OPEN_AFTER = 80;
const CLOSE_AFTER = 160;

export type Findings = { count: number; top: number };

/** Open findings per group: how many, and the most urgent priority. */
export function findingsByGroup(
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

const Step = memo(function Step({
  group,
  index,
  done,
  current,
  findings,
  onPick,
}: {
  group: ResolvedGroup;
  index: number;
  done: boolean;
  current: boolean;
  findings: Findings | undefined;
  onPick: (id: string) => void;
}) {
  return (
    <li>
      <Item asChild size="row" className="min-w-0 cursor-pointer">
        <button
          type="button"
          title={group.title}
          aria-current={current ? "step" : undefined}
          data-testid="sc-order-step"
          data-group={group.id}
          onClick={() => onPick(group.id)}
        >
          <span
            className={cx(
              "flex w-4 shrink-0 justify-center text-xs leading-5 tabular-nums",
              done ? "text-success" : "text-(--tertiary-foreground)",
            )}
          >
            {done ? <Icon name="Check" className="size-3.5" aria-hidden /> : index + 1}
            {done ? <span className="sr-only">Viewed</span> : null}
          </span>
          <span
            className={cx(
              "min-w-0 flex-1 truncate text-[13px] leading-5",
              current ? "font-medium text-foreground" : "text-muted-foreground",
            )}
          >
            {group.title}
          </span>
          {findings ? (
            <span className="flex shrink-0 items-center gap-1.5 text-xs leading-4 text-muted-foreground">
              <span
                aria-hidden
                className={cx(
                  "size-1.5 rounded-full",
                  DOT[findings.top as 0 | 1] ?? "bg-muted-foreground",
                )}
              />
              {findings.count}
              <span className="sr-only">
                {findings.count === 1 ? " open finding" : " open findings"}
              </span>
            </span>
          ) : (
            <Badge variant="count">
              {group.files.length}
              <span className="sr-only"> {group.files.length === 1 ? "file" : "files"}</span>
            </Badge>
          )}
        </button>
      </Item>
    </li>
  );
});

/** Up and Down move along the steps; Tab does too, as the steps are plain buttons. */
function onArrow(event: KeyboardEvent<HTMLElement>) {
  const by = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
  if (by === 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const steps = [...event.currentTarget.querySelectorAll<HTMLElement>("button")];
  const at = steps.indexOf(event.target as HTMLElement);
  event.preventDefault();
  // With no step focused yet, Up starts from the end as Down does from the top.
  steps[at < 0 && by < 0 ? steps.length - 1 : (at + by + steps.length) % steps.length]?.focus();
}

/** Opened by resting the pointer on it, or by a press or key, which also moves focus into the list. */
type Opened = "hover" | "press" | null;

export const ReadingOrder = memo(function ReadingOrder({
  resolved,
  viewed,
  groupOf,
  reading,
  findings,
  onPick,
  phone,
}: {
  resolved: ResolvedGuide;
  viewed: ReadonlySet<string>;
  groupOf: ReadonlyMap<string, string>;
  reading: Reading;
  findings: ReadonlyMap<string, Findings>;
  onPick: (id: string) => void;
  /** Too narrow a margin for a finger: the lines are the mouse's and the keyboard's. */
  phone: boolean;
}) {
  const current = useSyncExternalStore(reading.subscribe, () => {
    const path = reading.get();
    return path === null ? null : (groupOf.get(path) ?? null);
  });
  const [opened, setOpened] = useState<Opened>(null);
  const list = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);
  useEffect(() => cancel, [cancel]);
  const wait = (after: number, next: (now: Opened) => Opened) => {
    cancel();
    timer.current = setTimeout(() => setOpened(next), after);
  };
  /** Opens, closes or keeps the list now: a pointer's earlier wait no longer counts. */
  const settle = (next: SetStateAction<Opened>) => {
    cancel();
    setOpened(next);
  };
  // On a phone's width the list is a drawer, which only a press opens.
  const drawer = useIsCompactViewport();
  /** The list took focus, so closing it gives focus back; a pointer that only rests never does. */
  const tookFocus = useRef(false);
  const focusStep = () => {
    tookFocus.current = true;
    const steps = list.current;
    (
      steps?.querySelector<HTMLElement>("[aria-current=step]") ??
      steps?.querySelector<HTMLElement>("button")
    )?.focus();
  };
  const { groups } = resolved;
  if (groups.length < FEWEST_STEPS) return null;

  const at = groups.findIndex((group) => group.id === current);
  const hover = {
    onPointerEnter: (event: PointerEvent) => {
      if (event.pointerType === "mouse" && !drawer) wait(OPEN_AFTER, (now) => now ?? "hover");
    },
    onPointerLeave: (event: PointerEvent) => {
      if (event.pointerType === "mouse") wait(CLOSE_AFTER, (now) => (now === "hover" ? null : now));
    },
  };
  const where =
    at < 0
      ? plural(groups.length, "step")
      : `step ${at + 1} of ${groups.length}, ${groups[at]!.title}`;
  return (
    <Popover open={opened !== null} onOpenChange={(next) => settle(next ? "press" : null)}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`Reading order: ${where}`}
          data-testid="sc-reading-order"
          className={cx(
            "group/order absolute start-0 top-24 z-10 flex max-h-[calc(100%-8rem)] w-3 cursor-pointer flex-col justify-center overflow-hidden rounded-sm border-0 bg-transparent p-0 ps-0.5 outline-none focus-visible:ring-2 focus-visible:ring-ring @lg/guide:w-4 @lg/guide:ps-1 @3xl/guide:w-6",
            phone
              ? "pointer-coarse:hidden"
              : "pointer-coarse:min-h-11 pointer-coarse:w-11 pointer-coarse:ps-4",
          )}
          onClick={(event) => {
            // A press on lines the pointer already opened keeps the list, and moves into it.
            if (opened !== "hover") return;
            event.preventDefault();
            settle("press");
            focusStep();
          }}
          {...hover}
        >
          {groups.map((group) => (
            <span key={group.id} aria-hidden className="flex h-3 min-h-0 w-2 items-center">
              <span
                data-current={group.id === current || undefined}
                className="block h-px w-full bg-muted-foreground/70 transition-colors duration-150 group-hover/order:bg-muted-foreground data-current:h-0.5 data-current:bg-foreground motion-reduce:transition-none"
              />
            </span>
          ))}
        </button>
      </PopoverTrigger>
      <PopoverContent
        ref={list}
        side="right"
        align="start"
        collisionPadding={8}
        aria-label="Reading order"
        mobileTitle="Reading order"
        data-testid="sc-reading-order-list"
        className="max-h-[var(--radix-popover-content-available-height,80dvh)] w-80 overflow-y-auto overscroll-contain rounded-lg p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        onKeyDown={onArrow}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (opened === "press") focusStep();
        }}
        onCloseAutoFocus={(event) => {
          if (!tookFocus.current) event.preventDefault();
          tookFocus.current = false;
        }}
        {...hover}
      >
        <ol className="m-0 flex list-none flex-col p-0">
          {groups.map((group, index) => (
            <Step
              key={group.id}
              group={group}
              index={index}
              done={group.files.every((file) => viewed.has(file.path))}
              current={group.id === current}
              findings={findings.get(group.id)}
              onPick={(id) => {
                onPick(id);
                settle((now) => (now === "hover" ? now : null));
              }}
            />
          ))}
        </ol>
      </PopoverContent>
    </Popover>
  );
});

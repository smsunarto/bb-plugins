/**
 * Snooze in the app: the Later and Skip write with its optimistic cache
 * update, the Remind me later menu, the Pick a time… dialog, and the Snoozed
 * list the Overview folds under Needs you. Presets resolve in this client's
 * time zone; the server stores the instant.
 */
import {
  experimental_Icon as Icon,
  experimental_useRpcMutation as useRpcMutation,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { QueueItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import {
  formatSnoozeTime,
  localDateTimeValue,
  parseLocalDateTime,
  snoozePresets,
  snoozeProblem,
  SNOOZE_DEFAULT_MS,
} from "../contract/snooze.ts";
import { TAP } from "./banner-tokens.ts";
import { Button } from "@bb-plugins/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@bb-plugins/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { FieldDescription, FieldLabel, Field } from "@bb-plugins/ui/field";
import { Input } from "@bb-plugins/ui/input";
import { cn } from "@bb-plugins/ui/utils";

const FAR = Number.MAX_SAFE_INTEGER;

/**
 * Later and Skip for any row of one Captain, each patching the cached queue
 * before the server replies. `later(key)` snoozes an hour, `later(key, at)`
 * until `at`, and `later(key, null)` unsnoozes.
 */
export function useDefer(captainId: string) {
  const defer = useRpcMutation({
    contract: captainContract,
    method: "defer",
    optimistic({ key, action, until }, cache) {
      const patch =
        action === "skip"
          ? { skipOrder: FAR }
          : { snoozedUntil: until === undefined ? Date.now() + SNOOZE_DEFAULT_MS : until };
      const apply = <T extends QueueItem>(list: T[]): T[] =>
        list.map((item) => (item.key === key ? { ...item, ...patch } : item));
      cache.update("asks", { captainId }, (current) => ({ items: apply(current.items) }));
      cache.update("crew", { captainId }, (current) => ({ items: apply(current.items) }));
    },
  });
  return {
    later: (key: string, until?: number | null) =>
      defer.mutate({ captainId, key, action: "later", ...(until === undefined ? {} : { until }) }),
    skip: (key: string) => defer.mutate({ captainId, key, action: "skip" }),
  };
}

/**
 * Whether each Captain's Snoozed list is open in the Overview. Kept outside
 * the component, so the banner's `N later` can open it and a panel remount
 * keeps it.
 */
const snoozedOpen = new Map<string, boolean>();
const snoozedListeners = new Set<() => void>();
export function setSnoozedOpen(captainId: string, open: boolean): void {
  snoozedOpen.set(captainId, open);
  for (const listener of snoozedListeners) listener();
}
function subscribeSnoozed(listener: () => void): () => void {
  snoozedListeners.add(listener);
  return () => snoozedListeners.delete(listener);
}
export function useSnoozedOpen(captainId: string): boolean {
  return useSyncExternalStore(subscribeSnoozed, () => snoozedOpen.get(captainId) ?? false);
}

/** Captains whose snoozed items something asked to show, such as the Later chip, until an Overview shows them. */
const pendingReveals = new Set<string>();

/**
 * Opens the Snoozed list and asks the Overview to expand Needs you around it.
 * The request waits for an Overview that is not mounted yet, as when the chip
 * opens the Overview tab.
 */
export function revealSnoozed(captainId: string): void {
  pendingReveals.add(captainId);
  setSnoozedOpen(captainId, true);
}

/** Runs `onReveal` once for each pending `revealSnoozed` of this Captain, then clears it. */
export function useOnRevealSnoozed(captainId: string, onReveal: () => void): void {
  const pending = useSyncExternalStore(subscribeSnoozed, () => pendingReveals.has(captainId));
  useEffect(() => {
    if (!pending) return;
    pendingReveals.delete(captainId);
    for (const listener of snoozedListeners) listener();
    onReveal();
  }, [captainId, onReveal, pending]);
}

/**
 * Remind me later as a menu: In 1 hour, Later today, Tomorrow 9 AM, Monday 9
 * AM (Next week on a Monday) and Pick a time…. The presets are read as the
 * menu opens. `trigger` is the button that opens it. `onSnooze` is the one
 * current as the menu opens, so an item that arrives meanwhile is not the one
 * snoozed.
 */
export function SnoozeMenu({
  onSnooze,
  trigger,
}: {
  onSnooze: (until: number) => void;
  trigger: ReactNode;
}) {
  const [now, setNow] = useState(Date.now);
  const [picking, setPicking] = useState(false);
  const target = useRef(onSnooze);
  const snooze = (until: number) => target.current(until);
  const onOpenChange = (open: boolean) => {
    if (!open) return;
    target.current = onSnooze;
    setNow(Date.now);
  };
  return (
    <>
      <DropdownMenu onOpenChange={onOpenChange}>
        <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
        <DropdownMenuContent align="start" mobileTitle="Remind me later" className="min-w-52">
          {snoozePresets(now).map((preset) => (
            <DropdownMenuItem
              key={preset.id}
              data-snooze-preset={preset.id}
              className="pointer-coarse:min-h-11"
              onSelect={() => snooze(preset.at)}
            >
              {preset.label}
              <DropdownMenuShortcut className="tracking-normal tabular-nums">
                {formatSnoozeTime(preset.at, now)}
              </DropdownMenuShortcut>
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            data-snooze-preset="pick"
            className="pointer-coarse:min-h-11"
            onSelect={() => setPicking(true)}
          >
            <Icon name="Calendar" aria-hidden className="size-4" />
            Pick a time…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {picking ? (
        <PickTimeDialog
          onClose={() => setPicking(false)}
          onSnooze={(until) => {
            setPicking(false);
            snooze(until);
          }}
        />
      ) : null}
    </>
  );
}

/** Snooze until a local date and time; tomorrow 9 AM to start. */
export function PickTimeDialog({
  onSnooze,
  onClose,
}: {
  onSnooze: (until: number) => void;
  onClose: () => void;
}) {
  const id = useId();
  const [opened] = useState(Date.now);
  // The clock as of the last edit: the problem line and Snooze judge the time typed against it.
  const [edited, setEdited] = useState(() => ({
    value: localDateTimeValue(snoozePresets(opened)[2]!.at),
    at: opened,
  }));
  const value = edited.value;
  const until = parseLocalDateTime(value);
  const problem = snoozeProblem(until, edited.at);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-sm" data-testid="captain-snooze-pick">
        <DialogHeader>
          <DialogTitle>Remind me later</DialogTitle>
          <DialogDescription>It leaves Needs you until then, in your time zone.</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (problem === null) onSnooze(until);
          }}
        >
          <Field className="gap-1">
            <FieldLabel htmlFor={`${id}-at`}>Until</FieldLabel>
            <Input
              id={`${id}-at`}
              type="datetime-local"
              value={value}
              min={localDateTimeValue(opened)}
              className={cn(TAP, "h-8")}
              onChange={(event) => setEdited({ value: event.target.value, at: Date.now() })}
            />
            <FieldDescription aria-live="polite">
              {problem === null ? formatSnoozeTime(until, edited.at) : `Can't snooze: ${problem}`}
            </FieldDescription>
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" className={TAP} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" className={TAP} disabled={problem !== null}>
              Snooze
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** A row's one-line title, as the banner and the Overview show it. */
export function itemTitle(item: QueueItem): string {
  if (item.kind === "blocked") return `${item.role ?? "Crew"} needs you: ${item.title}`;
  return item.kind === "ask" || item.kind === "note" ? item.text : item.title;
}

/**
 * The items under Later, folded under a `Snoozed N` toggle, each with when it
 * comes back and Unsnooze; Unsnooze all with two or more. Renders nothing
 * when none is snoozed.
 */
export function SnoozedList({
  captainId,
  items,
  now,
}: {
  captainId: string;
  /** Snoozed items, the soonest back first. */
  items: readonly QueueItem[];
  now: number;
}) {
  const open = useSnoozedOpen(captainId);
  const body = useId();
  const { later } = useDefer(captainId);
  const [error, setError] = useState<string | null>(null);
  if (items.length === 0) return null;
  const unsnooze = (keys: readonly string[]) => {
    setError(null);
    for (const key of keys) {
      void later(key, null).catch((failure: unknown) => setError((failure as Error).message));
    }
  };
  return (
    <div data-testid="captain-snoozed" className="flex min-w-0 flex-col">
      <div className="flex min-w-0 items-center gap-1 pe-1">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          tone="muted"
          aria-expanded={open}
          aria-controls={body}
          className={cn(TAP, "min-w-0 flex-1 justify-start gap-1.5 px-2")}
          onClick={() => setSnoozedOpen(captainId, !open)}
        >
          <Icon name={open ? "ChevronDown" : "ChevronRight"} aria-hidden className="size-4" />
          <Icon name="Clock" aria-hidden className="size-3.5" />
          <span className="truncate">Snoozed</span>
          <span className="tabular-nums">{items.length}</span>
        </Button>
        {open && items.length >= 2 ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            tone="muted"
            className={cn(TAP, "shrink-0 px-2")}
            onClick={() => unsnooze(items.map((item) => item.key))}
          >
            Unsnooze all
          </Button>
        ) : null}
      </div>
      {open ? (
        <ul id={body} className="m-0 flex list-none flex-col p-0">
          {items.map((item) => (
            <li key={item.key} className="flex min-w-0 items-center gap-2 py-1 ps-8 pe-1">
              <span className="flex min-w-0 flex-1 flex-col">
                <span
                  className="truncate text-xs leading-5 text-foreground"
                  title={itemTitle(item)}
                >
                  {itemTitle(item)}
                </span>
                <span className="truncate text-xs leading-4 text-muted-foreground tabular-nums">
                  {[item.task, `until ${formatSnoozeTime(item.snoozedUntil ?? now, now)}`]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={cn(TAP, "shrink-0 px-2")}
                aria-label={`Unsnooze ${itemTitle(item)}`}
                onClick={() => unsnooze([item.key])}
              >
                Unsnooze
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {error === null ? null : (
        <p role="alert" className="m-0 px-2 py-1 text-xs leading-4 text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

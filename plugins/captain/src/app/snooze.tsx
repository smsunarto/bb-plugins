/**
 * Snooze in the app: the Later and Skip write with its optimistic cache
 * update, the Remind me later menu, the Pick a time… dialog, and the Snoozed
 * list the Overview folds under Needs you. Presets resolve in this client's
 * time zone; the server stores the instant.
 */
import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createKeyedStore } from "./collapsed-storage.ts";
import type { QueueItem } from "../contract/queue.ts";
import {
  formatSnoozeTime,
  localDateTimeValue,
  parseLocalDateTime,
  snoozePresets,
  snoozeProblem,
  SNOOZE_DEFAULT_MS,
} from "../contract/snooze.ts";
import { TapButton } from "./banner-dismiss.tsx";
import { TAP } from "./banner-tokens.ts";
import { useCaptainMutation } from "./rpc-hooks.ts";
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
  const defer = useCaptainMutation("defer", ({ key, action, until }, cache) => {
    const patch =
      action === "skip"
        ? { skipOrder: FAR }
        : { snoozedUntil: until === undefined ? Date.now() + SNOOZE_DEFAULT_MS : until };
    const apply = <T extends QueueItem>(list: T[]): T[] =>
      list.map((item) => (item.key === key ? { ...item, ...patch } : item));
    cache.update("asks", { captainId }, (current) => ({ items: apply(current.items) }));
    cache.update("crew", { captainId }, (current) => ({ items: apply(current.items) }));
  });
  return {
    later: (key: string, until?: number | null) =>
      defer.mutate({ captainId, key, action: "later", ...(until === undefined ? {} : { until }) }),
    skip: (key: string) => defer.mutate({ captainId, key, action: "skip" }),
  };
}

/**
 * Whether each Captain's Snoozed list is open in the Overview, and any pending
 * reveal requested by the banner's `N later` chip. Kept outside the component
 * so a panel remount keeps it.
 */
const snoozedStore = createKeyedStore<boolean>(false);
const pendingRevealStore = createKeyedStore<boolean>(false);

/**
 * Opens the Snoozed list and asks the Overview to expand Needs you around it.
 * The request waits for an Overview that is not mounted yet, as when the chip
 * opens the Overview tab.
 */
export function revealSnoozed(captainId: string): void {
  pendingRevealStore.set(captainId, true);
  snoozedStore.set(captainId, true);
}

/** Runs `onReveal` once for each pending `revealSnoozed` of this Captain, then clears it. */
export function useOnRevealSnoozed(captainId: string, onReveal: () => void): void {
  const pending = pendingRevealStore.use(captainId);
  useEffect(() => {
    if (!pending) return;
    pendingRevealStore.set(captainId, false);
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
export function SnoozeMenu(props: {
  onSnooze: (until: number) => void;
  /** Adds Dismiss: take the item off the banner without an answer. */
  onDismiss?: () => void;
  trigger: ReactNode;
}) {
  const { onSnooze, onDismiss, trigger } = props;
  const [now, setNow] = useState(Date.now);
  const [picking, setPicking] = useState(false);
  const target = useRef(onSnooze);
  const dismiss = useRef(onDismiss);
  const button = useRef<HTMLButtonElement>(null);
  // The surface around the item, which takes focus when the item leaves with the menu or dialog.
  const home = useRef<HTMLElement | null>(null);
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
    };
  }, []);
  const comeBack = () => {
    if (gone.current && document.activeElement === document.body)
      home.current?.focus({ preventScroll: true });
  };
  return (
    <>
      <DropdownMenu
        onOpenChange={(open) => {
          if (!open) return;
          target.current = onSnooze;
          dismiss.current = onDismiss;
          home.current = button.current?.closest("[data-bb-plugin-scope-captain]") ?? null;
          setNow(Date.now);
        }}
      >
        <DropdownMenuTrigger ref={button} asChild>
          {trigger}
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          mobileTitle="Remind me later"
          className="min-w-52"
          onCloseAutoFocus={comeBack}
        >
          {snoozePresets(now).map((preset) => (
            <DropdownMenuItem
              key={preset.id}
              data-snooze-preset={preset.id}
              className="pointer-coarse:min-h-11"
              onSelect={() => target.current(preset.at)}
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
          {onDismiss === undefined ? null : (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                data-captain-dismiss=""
                className="pointer-coarse:min-h-11"
                onSelect={() => dismiss.current?.()}
              >
                Dismiss
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {picking ? (
        <PickTimeDialog
          onClose={() => setPicking(false)}
          onGone={comeBack}
          onSnooze={(until) => {
            setPicking(false);
            target.current(until);
          }}
        />
      ) : null}
    </>
  );
}

/** Snooze until a local date and time; tomorrow 9 AM to start. */
export function PickTimeDialog(props: {
  onSnooze: (until: number) => void;
  onClose: () => void;
  /** The dialog has left the page, and focus with it. */
  onGone?: () => void;
}) {
  const { onSnooze, onClose, onGone } = props;
  const id = useId();
  const [opened] = useState(Date.now);
  // The clock as of the last edit: the problem line and Snooze judge the time typed against it.
  const [edited, setEdited] = useState(() => ({
    value: localDateTimeValue(snoozePresets(opened)[2]!.at),
    at: opened,
  }));
  const until = parseLocalDateTime(edited.value);
  const problem = snoozeProblem(until, edited.at);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="sm:max-w-sm"
        data-testid="captain-snooze-pick"
        onCloseAutoFocus={onGone}
      >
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
              value={edited.value}
              min={localDateTimeValue(opened)}
              className={cn(TAP, "h-8")}
              onChange={(event) => setEdited({ value: event.target.value, at: Date.now() })}
            />
            <FieldDescription aria-live="polite">
              {problem === null ? formatSnoozeTime(until, edited.at) : `Can't snooze: ${problem}`}
            </FieldDescription>
          </Field>
          <DialogFooter>
            <TapButton size="default" variant="outline" onClick={onClose}>
              Cancel
            </TapButton>
            <TapButton type="submit" size="default" variant="default" disabled={problem !== null}>
              Snooze
            </TapButton>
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
export function SnoozedList(props: {
  captainId: string;
  /** Snoozed items, the soonest back first. */
  items: readonly QueueItem[];
  now: number;
}) {
  const { captainId, items, now } = props;
  const open = snoozedStore.use(captainId);
  const body = useId();
  const { later } = useDefer(captainId);
  const [error, setError] = useState<string | null>(null);
  if (items.length === 0) return null;
  const unsnooze = (keys: readonly string[]) => {
    setError(null);
    for (const key of keys)
      void later(key, null).catch((failure: unknown) => setError((failure as Error).message));
  };
  return (
    <div data-testid="captain-snoozed" className="flex min-w-0 flex-col">
      <div className="flex min-w-0 items-center gap-1 pe-1">
        <TapButton
          tone="muted"
          aria-expanded={open}
          aria-controls={body}
          className="min-w-0 flex-1 justify-start gap-1.5 px-2"
          onClick={() => snoozedStore.set(captainId, !open)}
        >
          <Icon name={open ? "ChevronDown" : "ChevronRight"} aria-hidden className="size-4" />
          <Icon name="Clock" aria-hidden className="size-3.5" />
          <span className="truncate">Snoozed</span>
          <span className="tabular-nums">{items.length}</span>
        </TapButton>
        {open && items.length >= 2 ? (
          <TapButton
            tone="muted"
            className="shrink-0 px-2"
            onClick={() => unsnooze(items.map((item) => item.key))}
          >
            Unsnooze all
          </TapButton>
        ) : null}
      </div>
      {open ? (
        <ul id={body} className="m-0 flex list-none flex-col p-0">
          {items.map((item) => {
            const title = itemTitle(item);
            return (
              <li key={item.key} className="flex min-w-0 items-center gap-2 py-1 ps-8 pe-1">
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-xs leading-5 text-foreground" title={title}>
                    {title}
                  </span>
                  <span className="truncate text-xs leading-4 text-muted-foreground tabular-nums">
                    {[item.task, `until ${formatSnoozeTime(item.snoozedUntil ?? now, now)}`]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </span>
                <TapButton
                  variant="outline"
                  className="shrink-0 px-2"
                  aria-label={`Unsnooze ${title}`}
                  onClick={() => unsnooze([item.key])}
                >
                  Unsnooze
                </TapButton>
              </li>
            );
          })}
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

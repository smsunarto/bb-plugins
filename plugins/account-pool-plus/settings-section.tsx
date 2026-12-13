import { memo, useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type Modifier,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS, useEvent, useLazyMemo } from "@dnd-kit/utilities";
import {
  experimental_copyToClipboard,
  useBbNavigate,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@bb-plugins/ui/collapsible";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@bb-plugins/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { Icon } from "@bb-plugins/ui/icon";
import { Input } from "@bb-plugins/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@bb-plugins/ui/select";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
} from "@bb-plugins/ui/input-group";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { cn } from "@bb-plugins/ui/utils";
import { Switch } from "@bb-plugins/ui/switch";
import type {
  AccountSummary,
  AccountPoolConfig,
  AccountPoolConfigSetInput,
  AccountSelection,
  FamilyQuota,
  LimitWindow,
  LimitWindowSlot,
  LoginTarget,
  ModelFamily,
  PoolProvider,
  PoolStatus,
} from "./src/contracts.js";
import type { accountPoolRpcContract } from "./src/rpc.js";
import type { OAuthLoginStart } from "./src/oauth-login.js";
import type { CodexDeviceLoginStart } from "./src/codex-device-login.js";
import {
  accountPlan,
  accountSelectionSchema,
  accountSummarySchema,
  DEFAULT_ACCOUNT_POOL_CONFIG,
  limitWindowSlotSchema,
  modelFamilySchema,
  statusSchema,
} from "./src/contracts.js";
import { isPluginPrincipal } from "./src/plugin-principal.js";
import { blockingResetAt } from "./src/quota.js";
import { ACCOUNT_POOL_ACCOUNTS_CHANGED, ACCOUNT_POOL_CONFIG_CHANGED } from "./src/realtime.js";

function isNonImeKey(event: React.KeyboardEvent, key: string): boolean {
  return event.key === key && !event.nativeEvent.isComposing;
}

function ResourceRowDetailChevron() {
  return (
    <Icon
      name="ChevronRight"
      aria-hidden="true"
      className="size-4 text-muted-foreground opacity-60 transition-opacity group-hover:opacity-100"
    />
  );
}

type DialogState =
  | { kind: "account" | "priority" | "remove"; accountId: string }
  | {
      kind: "claude-login" | "codex-login";
      target: LoginTarget;
    }
  | { kind: "api-key" }
  | null;

const NEW_LOGIN: LoginTarget = { kind: "add", label: null, priority: 100 };

type ConfigField = Exclude<keyof AccountPoolConfig, "parentMode" | "accountSelection">;

const CONFIG_FIELDS: readonly ConfigField[] = [
  "anthropicUpstreamBaseUrl",
  "codexUpstreamBaseUrl",
  "switchThreshold",
];

const ACCOUNT_ACTIONS = ["toggle", "priority", "refresh", "relogin", "remove"] as const;

const PROVIDERS: Array<{
  id: PoolProvider;
  title: string;
  description: string;
}> = [
  {
    id: "claude",
    title: "Claude",
    description: "Claude Code threads on every machine route through these accounts.",
  },
  {
    id: "codex",
    title: "Codex",
    description: "Codex threads route through these ChatGPT accounts.",
  },
];
const FAMILY_LABELS: Record<ModelFamily, string> = {
  fable: "Fable 7 day",
  sonnet: "Sonnet 7 day",
  opus: "Opus 7 day",
  haiku: "Haiku 7 day",
  other: "Other 7 day",
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function httpUrlError(value: string): string | null {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:" ? null : "Must be an HTTP or HTTPS URL.";
  } catch {
    return "Must be a valid URL.";
  }
}

// The stored threshold is a 0-1 fraction; the UI edits it as a percent, like every other quota value.
function thresholdPercentText(fraction: number): string {
  return String(Number((fraction * 100).toFixed(2)));
}

function configDrafts(config: AccountPoolConfig): Record<ConfigField, string> {
  return {
    anthropicUpstreamBaseUrl: config.anthropicUpstreamBaseUrl,
    codexUpstreamBaseUrl: config.codexUpstreamBaseUrl,
    switchThreshold: thresholdPercentText(config.switchThreshold),
  };
}
function parentHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

function parentBannerBody(parent: NonNullable<PoolStatus["parent"]>): string {
  const host = parentHost(parent.baseUrl);
  if (parent.mode !== "proxy") {
    return `This server was started from a thread on ${host}. Turn this on to send Claude and Codex requests to its pool instead of using the accounts below.`;
  }
  const served = PROVIDERS.filter((provider) => parent.availability[provider.id]).map(
    (provider) => provider.title,
  );
  if (served.length === 0) {
    return `${host} has no accounts available right now, so nothing is being sent there. Requests fall back to each provider's own credentials.`;
  }
  const missing = PROVIDERS.filter((provider) => !parent.availability[provider.id]).map(
    (provider) => provider.title,
  );
  const routed = `${served.join(" and ")} requests are sent to the pool on ${host}.`;
  return missing.length === 0
    ? `${routed} Accounts on this server are not used while this is on.`
    : `${routed} ${missing.join(" and ")} has no accounts there, so those requests fall back to their own credentials.`;
}
function percent(value: number | null): string {
  return value === null ? "—" : `${Math.round(value * 100)}%`;
}
function relative(timestamp: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - timestamp) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}
function windowShortLabel(window: LimitWindow): string {
  if (window.windowMinutes === null) return window.slot === "primary" ? "LIMIT" : "LIMIT 2";
  if (window.windowMinutes % 1_440 === 0) return `${window.windowMinutes / 1_440}D`;
  if (window.windowMinutes % 60 === 0) return `${window.windowMinutes / 60}H`;
  return `${window.windowMinutes}M`;
}
function windowLongLabel(window: LimitWindow): string {
  if (window.windowMinutes === null)
    return window.slot === "primary" ? "Usage limit" : "Secondary limit";
  if (window.windowMinutes === 7 * 24 * 60) return "Weekly";
  if (window.windowMinutes % 1_440 === 0) return `${window.windowMinutes / 1_440} day`;
  if (window.windowMinutes % 60 === 0) return `${window.windowMinutes / 60} hour`;
  return `${window.windowMinutes} minute`;
}
function resetLabel(timestamp: number | null): string {
  if (timestamp === null) return "";
  const minutes = Math.ceil((timestamp - Date.now()) / 60_000);
  if (minutes <= 0) return "resetting now";
  if (minutes < 1_440)
    return `resets in ${minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`}`;
  return `resets ${new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(timestamp)}`;
}
const STATUS_CACHE_KEY = "account-pool-plus:status";

// A cache written before account selection existed has no `active` field. Keep its rows and
// treat the marker as unknown (no badge) until live status arrives.
const cachedStatusSchema = statusSchema.extend({
  accounts: accountSummarySchema
    .extend({ active: accountSummarySchema.shape.active.optional() })
    .transform((account) => ({ ...account, active: account.active ?? false }))
    .array(),
});

function readCachedStatus(): PoolStatus | null {
  try {
    const raw = window.localStorage.getItem(STATUS_CACHE_KEY);
    if (raw === null) return null;
    const parsed = cachedStatusSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function writeCachedStatus(status: PoolStatus): void {
  try {
    window.localStorage.setItem(STATUS_CACHE_KEY, JSON.stringify(status));
  } catch {
    return;
  }
}

// One save announces itself through its own reply and through config and account events, so
// refreshes requested this close together share one status read.
const STATUS_REFRESH_COALESCE_MS = 150;
// Time alone moves the Active account (a hold ends, a conversation goes idle), so an open, visible
// page re-reads status this often.
const STATUS_POLL_MS = 30_000;

interface ScheduledRead {
  timer: ReturnType<typeof setTimeout>;
  done: Promise<void>;
  settle: () => void;
}

/**
 * Reads pool status for the page, one read at a time.
 * - `read` starts a read now, or, while one is in flight, queues a single follow-up read after it.
 * - `refresh` joins refreshes requested within a short window into one `read`.
 * - Window focus and a 30-second poll read only while the page is visible and connected and no
 *   read is in flight or queued, so a slow read is never superseded; a returning connection reads
 *   once.
 * - After the page closes, nothing starts a read and no reply touches the page or the saved copy.
 */
function useStatusReader(
  readStatus: () => Promise<PoolStatus>,
  apply: (next: PoolStatus) => void,
  fail: (error: unknown) => void,
): { read: () => Promise<void>; refresh: () => Promise<void> } {
  const open = useRef(true);
  const inFlight = useRef<Promise<void> | null>(null);
  const followUp = useRef<Promise<void> | null>(null);
  const scheduled = useRef<ScheduledRead | null>(null);
  const connection = useRealtimeConnectionState();
  const connected = useRef(connection === "connected");
  const reconnecting = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
      const pending = scheduled.current;
      scheduled.current = null;
      if (pending !== null) {
        clearTimeout(pending.timer);
        pending.settle();
      }
    };
  }, []);
  const readOnce = useCallback(async () => {
    try {
      const next = await readStatus();
      if (!open.current) return;
      writeCachedStatus(next);
      apply(next);
    } catch (error) {
      if (open.current) fail(error);
    }
  }, [apply, fail, readStatus]);
  const start = useCallback(() => {
    const started = readOnce().finally(() => {
      inFlight.current = null;
    });
    inFlight.current = started;
    return started;
  }, [readOnce]);
  const read = useCallback((): Promise<void> => {
    if (!open.current) return Promise.resolve();
    if (followUp.current !== null) return followUp.current;
    const current = inFlight.current;
    if (current === null) return start();
    const next = current.then(() => {
      followUp.current = null;
      return open.current ? start() : undefined;
    });
    followUp.current = next;
    return next;
  }, [start]);
  const refresh = useCallback(() => {
    if (!open.current) return Promise.resolve();
    if (scheduled.current !== null) return scheduled.current.done;
    let settle = (): void => undefined;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const timer = setTimeout(() => {
      scheduled.current = null;
      void read().then(settle);
    }, STATUS_REFRESH_COALESCE_MS);
    scheduled.current = { timer, done, settle };
    return done;
  }, [read]);
  // The first connect is not a reconnect; only a return from `reconnecting` reads again.
  useEffect(() => {
    connected.current = connection === "connected";
    if (connection === "reconnecting") reconnecting.current = true;
    else if (connection === "connected" && reconnecting.current) {
      reconnecting.current = false;
      void refresh();
    }
  }, [connection, refresh]);
  useEffect(() => {
    const passive = () => {
      const busy =
        inFlight.current !== null || followUp.current !== null || scheduled.current !== null;
      const reachable = connected.current && navigator.onLine;
      if (!busy && reachable && document.visibilityState === "visible") void refresh();
    };
    const interval = setInterval(passive, STATUS_POLL_MS);
    const onOnline = () => void refresh();
    window.addEventListener("focus", passive);
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", passive);
    return () => {
      clearInterval(interval);
      window.removeEventListener("focus", passive);
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", passive);
    };
  }, [refresh]);
  return { read, refresh };
}

function statusPresentation(account: AccountSummary): {
  label: string;
  dot: string;
} {
  if (account.status === "held")
    return {
      label: `Held${account.heldUntil === null ? "" : ` · retry at ${new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(account.heldUntil)}`}`,
      dot: "bg-warning",
    };
  if (account.status === "exhausted") {
    const resetAt = blockingResetAt(account, null, Date.now());
    return {
      label: `Exhausted${resetAt === null ? "" : ` · ${resetLabel(resetAt)}`}`,
      dot: "bg-destructive",
    };
  }
  if (account.status === "error") return { label: "Error", dot: "bg-destructive" };
  if (account.status === "disabled") return { label: "Disabled", dot: "bg-muted-foreground" };
  return { label: "Ready", dot: "bg-success" };
}
function tier(account: AccountSummary): string {
  return accountPlan(account)?.label ?? (account.kind === "api-key" ? "API key" : "OAuth");
}
function secondaryEmail(account: AccountSummary): string | null {
  return account.email === null || account.email === account.label ? null : account.email;
}
function SettingsBadge({ children }: { children: ReactNode }) {
  return (
    <Badge variant="outline" size="sm" className="text-muted-foreground">
      {children}
    </Badge>
  );
}
// Marks the accounts new conversations start on, so a pool stuck on a fallback is visible.
function ActiveBadge({ active }: { active: boolean }) {
  if (!active) return null;
  return (
    <Badge variant="default" size="sm">
      Active
    </Badge>
  );
}

const ACCOUNT_SELECTION_TITLES: Record<AccountSelection, string> = {
  stay: "Stay until limit",
  first: "Back to first",
  spread: "Spread load",
  "expiring-first": "Expiring quota first",
};

function accountSelectionDescription(selection: AccountSelection): string {
  switch (selection) {
    case "stay":
      return "Keep using the current account until it nears a limit or fails, then move down the list. Earlier accounts aren't used again when they recover.";
    case "first":
      return "Always start on the highest account in the list that has room, so the pool returns to it as soon as it recovers.";
    case "spread":
      return "Start on the account with the fewest active conversations, then the one with the most weekly quota to spare.";
    case "expiring-first":
      return "Start on the account whose weekly quota resets soonest, so it gets used before it's lost. Accounts with no known reset go last.";
  }
}

// Re-renders the settings page each minute so "used 3 min ago" and "resets in 12m" stay true.
function useMinuteTick(): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    const interval = window.setInterval(() => setTick((tick) => tick + 1), 60_000);
    return () => window.clearInterval(interval);
  }, []);
}

function SettingsSection({
  title,
  description,
  action,
  children,
}: {
  title: string;
  description: string;
  action: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="@container/pool-section flex flex-col gap-3">
      <div className="flex flex-col gap-3 @min-[36rem]/pool-section:flex-row @min-[36rem]/pool-section:items-start @min-[36rem]/pool-section:justify-between @min-[36rem]/pool-section:gap-4">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-foreground">{title}</h2>
          <p className="mt-0.5 text-xs leading-snug text-muted-foreground">{description}</p>
        </div>
        <div className="shrink-0 self-start">{action}</div>
      </div>
      <div className="border-t border-border">{children}</div>
    </section>
  );
}

type QuotaSlot = {
  key: string;
  label: string;
  utilization: number | null;
  status: string | null;
};

const CLAUDE_WINDOW_LABELS = {
  primary: { short: "5H", long: "5 hour" },
  secondary: { short: "7D", long: "7 day" },
} as const satisfies Record<LimitWindowSlot, { short: string; long: string }>;

type DisplayWindow = {
  key: string;
  short: string;
  long: string;
  quota: FamilyQuota | null;
};

function displayWindows(account: AccountSummary): DisplayWindow[] {
  if (account.provider === "codex")
    return account.limitWindows.map((window) => ({
      key: window.slot,
      short: windowShortLabel(window),
      long: windowLongLabel(window),
      quota: window,
    }));
  const observed =
    account.limitWindows.length === 0
      ? limitWindowSlotSchema.options.map((slot) => ({ slot, quota: null }))
      : account.limitWindows.map((window) => ({
          slot: window.slot,
          quota: window,
        }));
  return observed.map(({ slot, quota }) => ({
    key: slot,
    short: CLAUDE_WINDOW_LABELS[slot].short,
    long: CLAUDE_WINDOW_LABELS[slot].long,
    quota,
  }));
}

function quotaSlots(account: AccountSummary): QuotaSlot[] {
  const windows = displayWindows(account).map((window) => ({
    key: window.key,
    label: window.short,
    utilization: window.quota?.utilization ?? null,
    status: window.quota?.status ?? null,
  }));
  if (account.provider === "codex")
    return windows.length === 0
      ? [{ key: "primary", label: "LIMIT", utilization: null, status: null }]
      : windows;
  return [
    ...windows,
    {
      key: "fable",
      label: "FABLE",
      utilization: account.familyWeekly.fable?.utilization ?? null,
      status: account.familyWeekly.fable?.status ?? null,
    },
  ];
}

function quotaToneClass(slot: QuotaSlot, threshold: number): string {
  if (
    slot.status?.toLowerCase() === "rejected" ||
    (slot.utilization !== null && slot.utilization >= 1)
  )
    return "text-destructive-text";
  if (slot.utilization !== null && slot.utilization >= threshold - 0.1) return "text-warning-text";
  return slot.utilization === null ? "text-muted-foreground" : "text-foreground";
}

function QuotaValue({
  slot,
  threshold,
  refreshing,
}: {
  slot: QuotaSlot;
  threshold: number;
  refreshing: boolean;
}) {
  return (
    <div
      className={cn(
        "w-16 text-left tabular-nums transition-opacity @min-[32rem]/account-row:text-right",
        refreshing && "opacity-50",
      )}
    >
      <div className="text-xs uppercase tracking-wide text-muted-foreground">{slot.label}</div>
      <div className={cn("text-xs font-semibold", quotaToneClass(slot, threshold))}>
        {percent(slot.utilization)}
      </div>
    </div>
  );
}

const restrictAccountDragToVerticalAxis: Modifier = ({ transform }) => ({
  ...transform,
  x: 0,
});
const accountDragModifiers: Modifier[] = [restrictAccountDragToVerticalAxis];
// useSensor keys its activators by options identity. Fresh options wake every draggable.
const pointerOptions = { activationConstraint: { distance: 4 } };
const keyboardOptions = { coordinateGetter: sortableKeyboardCoordinates };

// SortableContext invalidates every useSortable consumer when its items array changes.
function SortableAccounts({
  accounts,
  children,
}: {
  accounts: AccountSummary[];
  children: ReactNode;
}) {
  const ids = useLazyMemo<string[]>(
    (previous) => {
      if (previous?.length === accounts.length && accounts.every(({ id }, i) => previous[i] === id))
        return previous;
      return accounts.map(({ id }) => id);
    },
    [accounts],
  );
  return (
    <SortableContext items={ids} strategy={verticalListSortingStrategy}>
      {children}
    </SortableContext>
  );
}

const AccountRow = memo(function AccountRow({
  account,
  label,
  dot,
  lastUsed,
  threshold,
  pending,
  refreshing,
  onAction,
  onOpen,
  reorderDisabled,
}: {
  account: AccountSummary;
  label: string;
  dot: string;
  lastUsed: string | null;
  threshold: number;
  pending: boolean;
  refreshing: boolean;
  onAction: (account: AccountSummary, action: (typeof ACCOUNT_ACTIONS)[number]) => void;
  onOpen: (id: string) => void;
  reorderDisabled: boolean;
}) {
  const slots = quotaSlots(account);
  const email = secondaryEmail(account);
  const summaryId = useId();
  const {
    attributes,
    isDragging,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
  } = useSortable({ id: account.id, disabled: pending || reorderDisabled });
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        "@container/account-row flex items-center gap-3 text-sm",
        isDragging && "relative z-10 rounded-md bg-card opacity-90 shadow-lift",
      )}
    >
      <Button
        ref={setActivatorNodeRef}
        type="button"
        variant="ghost"
        size="icon"
        className="size-8 shrink-0 touch-none text-muted-foreground enabled:cursor-grab enabled:active:cursor-grabbing max-md:pointer-coarse:size-11"
        disabled={pending || reorderDisabled}
        aria-label={`Reorder ${account.label}`}
        {...attributes}
        {...listeners}
      >
        <Icon name="DragDropVertical" aria-hidden="true" />
      </Button>
      <div
        className={cn(
          "group relative -mx-2 flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-2.5 transition-colors hover:bg-state-hover focus-within:bg-state-hover",
          isDragging && "select-none",
          !account.enabled && "opacity-55",
        )}
      >
        <button
          type="button"
          className="grid min-w-0 flex-1 grid-cols-1 items-center gap-y-1.5 rounded-md text-left outline-none after:absolute after:inset-0 after:rounded-md after:content-[''] focus-visible:ring-2 focus-visible:ring-ring @min-[32rem]/account-row:grid-cols-[minmax(0,1fr)_auto] @min-[32rem]/account-row:gap-y-0"
          aria-label={`Open ${account.label} details`}
          aria-describedby={summaryId}
          onClick={() => onOpen(account.id)}
        >
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="truncate text-sm font-medium text-foreground">{account.label}</span>
              {email === null ? null : (
                <span className="min-w-0 truncate text-xs text-muted-foreground">{email}</span>
              )}
              <SettingsBadge>{tier(account)}</SettingsBadge>
              <ActiveBadge active={account.active} />
              {account.extraUsage?.status === "allowed" ? (
                <SettingsBadge>Extra usage available</SettingsBadge>
              ) : null}
            </div>
            <div
              id={summaryId}
              className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground"
            >
              <span className="inline-flex shrink-0 items-center gap-1.5">
                <span className={cn("size-1.5 rounded-full", dot)} />
                {label}
              </span>
              {lastUsed === null ? null : <span>used {lastUsed}</span>}
              {refreshing ? <span>refreshing usage…</span> : null}
              <span className="sr-only">
                {slots.map((slot) => `${slot.label} ${percent(slot.utilization)}`).join(", ")}
              </span>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 @min-[32rem]/account-row:flex-nowrap @min-[32rem]/account-row:gap-1">
            {slots.map((slot) => (
              <QuotaValue
                key={slot.key}
                slot={slot}
                threshold={threshold}
                refreshing={refreshing}
              />
            ))}
          </div>
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="relative h-7 w-7 shrink-0 data-[state=open]:bg-state-active max-md:pointer-coarse:size-11"
              aria-label={`${account.label} actions`}
            >
              <Icon name="MoreHorizontal" className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuItem disabled={pending} onSelect={() => onAction(account, "toggle")}>
              <Icon name={account.enabled ? "Circle" : "CircleCheck"} />
              {account.enabled ? "Disable" : "Enable"}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={pending} onSelect={() => onAction(account, "priority")}>
              <Icon name="ListView" />
              Set priority…
            </DropdownMenuItem>
            <DropdownMenuItem disabled={pending} onSelect={() => onAction(account, "refresh")}>
              <Icon name="RotateCcw" />
              Refresh usage
            </DropdownMenuItem>
            {account.kind === "oauth" ? (
              <DropdownMenuItem disabled={pending} onSelect={() => onAction(account, "relogin")}>
                <Icon name="UserRound" />
                Sign in again…
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              disabled={pending}
              onSelect={() => onAction(account, "remove")}
            >
              <Icon name="Trash2" />
              Remove
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {/* Decorative: the row button's overlay already opens the details here. */}
        <ResourceRowDetailChevron />
      </div>
    </div>
  );
});

function AddAccountMenu({
  provider,
  onChoose,
}: {
  provider: PoolProvider;
  onChoose: (choice: "login" | "api-key") => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="outline">
          <Icon name="Plus" className="size-3.5" />
          Add account
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuItem className="items-start py-2" onSelect={() => onChoose("login")}>
          <Icon name="UserRound" className="mt-0.5" />
          <span>
            <span className="block">Sign in to {provider === "claude" ? "Claude" : "Codex"}</span>
            <span className="block text-xs text-muted-foreground">
              {provider === "claude"
                ? "Opens claude.ai, paste the code back"
                : "Opens ChatGPT with a device code"}
            </span>
          </span>
        </DropdownMenuItem>
        {provider === "claude" ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem className="items-start py-2" onSelect={() => onChoose("api-key")}>
              <Icon name="Lock" className="mt-0.5" />
              <span>
                <span className="block">Add API key…</span>
                <span className="block text-xs text-muted-foreground">
                  Metered fallback, never routes first
                </span>
              </span>
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function StepIndicator({ step }: { step: 1 | 2 | 3 }) {
  return (
    <div className="flex gap-1.5">
      <span className="sr-only">{`Step ${step} of 3`}</span>
      {[1, 2, 3].map((value) => (
        <span
          key={value}
          aria-hidden="true"
          className={cn("h-1 flex-1 rounded-full", value <= step ? "bg-primary" : "bg-muted")}
        />
      ))}
    </div>
  );
}
function QuotaDetail({
  label,
  quota,
  threshold,
}: {
  label: string;
  quota: FamilyQuota | null;
  threshold: number;
}) {
  const utilization = quota?.utilization ?? null;
  return (
    <div className="grid grid-cols-[7rem_1fr] items-center gap-3 text-sm">
      <div className="text-muted-foreground">{label}</div>
      <div className="min-w-0">
        <div className="mb-1 h-1.5 overflow-hidden rounded-full bg-muted">
          <div
            className={cn(
              "h-full rounded-full",
              utilization !== null && utilization >= 1
                ? "bg-destructive"
                : utilization !== null && utilization >= threshold - 0.1
                  ? "bg-warning"
                  : "bg-primary",
            )}
            style={{
              width: `${Math.min(100, Math.max(0, (utilization ?? 0) * 100))}%`,
            }}
          />
        </div>
        <div className="text-xs text-muted-foreground">
          {percent(utilization)}
          {quota?.resetAt === null || quota === null ? "" : ` · ${resetLabel(quota.resetAt)}`} ·
          other accounts preferred from {Math.round(threshold * 100)}%
        </div>
      </div>
    </div>
  );
}

type CopyState = "idle" | "copied" | "manual";

function useCopyToClipboard(text: string, selectFallback: () => void) {
  const [copyRecord, setCopyRecord] = useState<{ text: string; state: CopyState }>({
    text,
    state: "idle",
  });
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  const copy = useCallback(() => {
    const copyText = async () => {
      const copied = await experimental_copyToClipboard({ text });
      if (!copied) {
        selectFallback();
        setCopyRecord({ text, state: "manual" });
        return;
      }
      setCopyRecord({ text, state: "copied" });
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopyRecord({ text, state: "idle" }), 1500);
    };
    void copyText();
  }, [text, selectFallback]);

  const copyState: CopyState = copyRecord.text === text ? copyRecord.state : "idle";
  return { copyState, copy };
}

function UserCodeBlock({ userCode }: { userCode: string }) {
  const codeRef = useRef<HTMLSpanElement>(null);
  const selectCode = useCallback(() => {
    const element = codeRef.current;
    if (element === null) return;
    const selection = window.getSelection();
    if (selection === null) return;
    const range = document.createRange();
    range.selectNodeContents(element);
    selection.removeAllRanges();
    selection.addRange(range);
  }, []);
  const { copyState, copy } = useCopyToClipboard(userCode, selectCode);

  return (
    <div className="rounded-lg border border-border bg-surface-recessed px-4 py-4">
      <div className="grid grid-cols-[1fr_auto_1fr] items-center">
        <span
          ref={codeRef}
          className="col-start-2 select-all text-center font-mono text-2xl font-semibold tracking-widest"
          aria-label="Codex user code"
        >
          {userCode}
        </span>
        <Button
          type="button"
          variant="ghost"
          aria-label="Copy Codex sign-in code"
          className="col-start-3 size-9 justify-self-start text-muted-foreground hover:text-foreground max-md:pointer-coarse:size-11"
          onClick={copy}
        >
          <Icon name={copyState === "copied" ? "Check" : "Copy"} />
        </Button>
      </div>
      <span aria-live="polite" className="sr-only">
        {copyState === "copied"
          ? "Sign-in code copied"
          : copyState === "manual"
            ? "Your browser blocked copying. The code is selected; copy it manually."
            : ""}
      </span>
    </div>
  );
}

function AuthorizationUrlRow({
  name,
  url,
  openUrl,
}: {
  name: string;
  url: string;
  openUrl: (url: string) => boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const selectUrl = useCallback(() => {
    inputRef.current?.select();
  }, []);
  const { copyState, copy } = useCopyToClipboard(url, selectUrl);

  return (
    <div>
      <div className="flex gap-2">
        <Input ref={inputRef} readOnly value={url} aria-label={`${name} authorization URL`} />
        <Button
          variant="outline"
          className="shrink-0"
          aria-label={`Copy ${name} authorization URL`}
          onClick={copy}
        >
          {copyState === "copied" ? "Copied" : "Copy"}
        </Button>
        <Button className="shrink-0" onClick={() => openUrl(url)}>
          Open
        </Button>
      </div>
      <span aria-live="polite" className="sr-only">
        {copyState === "copied"
          ? "Authorization URL copied"
          : copyState === "manual"
            ? "Your browser blocked copying. The URL is selected; copy it manually."
            : ""}
      </span>
    </div>
  );
}

function DialogFrame({
  title,
  children,
  footer,
  footerClassName,
  error = null,
  onSubmit,
  className,
}: {
  title: string;
  children: ReactNode;
  footer: ReactNode;
  footerClassName?: string;
  /** An action error raised by this dialog, shown inside it rather than on the page behind. */
  error?: string | null;
  /** Makes the body and footer a form, so Enter in a field submits it. */
  onSubmit?: () => void;
  className?: string;
}) {
  const body = (
    <>
      {/* The 4px gutter keeps the kit's 2px outer focus rings inside the scroll box. */}
      <div className="-m-1 flex min-h-0 flex-col gap-5 overflow-y-auto p-1">
        {children}
        {error === null ? null : (
          <p role="alert" className="text-sm text-destructive-text">
            {error}
          </p>
        )}
      </div>
      {footer === null ? null : (
        <DialogFooter className={cn("gap-2 sm:items-center", footerClassName)}>
          {footer}
        </DialogFooter>
      )}
    </>
  );
  return (
    <DialogContent
      hideCloseButton
      className={cn("max-h-[85vh] grid-rows-[auto_minmax(0,1fr)_auto]", className)}
    >
      <DialogHeader className="flex-row items-start justify-between gap-4">
        <DialogTitle>{title}</DialogTitle>
        <DialogClose className="-mr-1 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm opacity-70 transition-opacity hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 max-md:pointer-coarse:-my-2.5 max-md:pointer-coarse:-mr-2.5 max-md:pointer-coarse:size-11">
          <Icon name="X" className="size-4" />
          <span className="sr-only">Close</span>
        </DialogClose>
      </DialogHeader>
      {onSubmit === undefined ? (
        body
      ) : (
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit();
          }}
        >
          {body}
        </form>
      )}
    </DialogContent>
  );
}

function ConfigFieldRow({
  label,
  description,
  error,
  compact = false,
  children,
}: {
  label: string;
  description: string;
  error: string | null;
  /** Size the control to its content, as for a select, instead of a fixed input column. */
  compact?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="@container/config-row">
      <div className="flex flex-col gap-2 py-2.5 @min-[32rem]/config-row:flex-row @min-[32rem]/config-row:items-start @min-[32rem]/config-row:justify-between @min-[32rem]/config-row:gap-4">
        <div className="min-w-0">
          <div className="text-sm text-foreground">{label}</div>
          <div className="mt-0.5 text-xs text-muted-foreground">{description}</div>
        </div>
        <div
          className={cn(
            "w-full shrink-0 @min-[32rem]/config-row:max-w-[50%]",
            compact ? "@min-[32rem]/config-row:w-auto" : "@min-[32rem]/config-row:w-80",
          )}
        >
          {children}
          {error === null ? null : (
            <p className="mt-1 text-xs text-destructive-text" role="alert">
              {error}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

function AccountSelectionCard({
  config,
  saving,
  error,
  onSelect,
}: {
  config: AccountPoolConfig | null;
  saving: boolean;
  error: string | null;
  onSelect: (next: AccountSelection) => void;
}) {
  const selection = config?.accountSelection ?? DEFAULT_ACCOUNT_POOL_CONFIG.accountSelection;
  return (
    <div className="rounded-lg border border-border px-4">
      <ConfigFieldRow
        label="Account selection"
        description={`Which account new conversations start on. ${accountSelectionDescription(selection)}`}
        error={error}
        compact
      >
        <Select
          value={selection}
          disabled={config === null || saving}
          onValueChange={(value) => onSelect(accountSelectionSchema.parse(value))}
        >
          <SelectTrigger
            aria-label="Account selection"
            className="w-full @min-[32rem]/config-row:w-auto"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {accountSelectionSchema.options.map((option) => (
                <SelectItem key={option} value={option}>
                  {ACCOUNT_SELECTION_TITLES[option]}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </ConfigFieldRow>
    </div>
  );
}

// oxlint-disable-next-line complexity/complexity -- one settings page or dialog state machine; splitting it is a separate refactor
export function AccountPoolSettings() {
  const rpc = useRpc<typeof accountPoolRpcContract>();
  const navigate = useBbNavigate();
  const [status, setStatus] = useState<PoolStatus | null>(readCachedStatus);
  const [statusIsCached, setStatusIsCached] = useState(status !== null);
  const [config, setConfig] = useState<AccountPoolConfig | null>(null);
  const [drafts, setDrafts] = useState<Record<ConfigField, string>>({
    anthropicUpstreamBaseUrl: "",
    codexUpstreamBaseUrl: "",
    switchThreshold: "",
  });
  const [configErrors, setConfigErrors] = useState<Record<ConfigField, string | null>>({
    anthropicUpstreamBaseUrl: null,
    codexUpstreamBaseUrl: null,
    switchThreshold: null,
  });
  const [dialog, setDialog] = useState<DialogState>(null);
  // Errors are kept per surface so a background refresh failure never blocks or leaks into sign-in.
  const [statusLoadError, setStatusLoadError] = useState<string | null>(null);
  const [configLoadError, setConfigLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [codexPollNotice, setCodexPollNotice] = useState<string | null>(null);
  useMinuteTick();
  const [pending, setPending] = useState<ReadonlyMap<string, boolean | null>>(() => new Map());
  // One flag for every config control, so a field and the selection never save at once.
  const configSaving =
    pending.has("config-accountSelection") ||
    CONFIG_FIELDS.some((field) => pending.has(`config-${field}`));
  const [optimisticOrder, setOptimisticOrder] = useState<{
    provider: PoolProvider;
    ids: string[];
  } | null>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, pointerOptions),
    useSensor(KeyboardSensor, keyboardOptions),
  );
  const [loginStep, setLoginStep] = useState<OAuthLoginStart | null>(null);
  const [codexStep, setCodexStep] = useState<CodexDeviceLoginStart | null>(null);
  const [loginDone, setLoginDone] = useState<string | null>(null);
  const [pastedCode, setPastedCode] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [priority, setPriority] = useState("100");
  const [countdown, setCountdown] = useState(0);
  const mounted = useRef(true);
  const threshold = config?.switchThreshold ?? DEFAULT_ACCOUNT_POOL_CONFIG.switchThreshold;
  const [accountSelectionError, setAccountSelectionError] = useState<string | null>(null);
  const appliedConfig = useRef<AccountPoolConfig | null>(null);
  // Resets the draft and error of each field whose stored value changed, together, and leaves an
  // unrelated field's in-progress draft and its error alone.
  const applyConfig = useCallback((next: AccountPoolConfig) => {
    const previous = appliedConfig.current;
    appliedConfig.current = next;
    setConfig(next);
    const changed = CONFIG_FIELDS.filter(
      (field) => previous === null || previous[field] !== next[field],
    );
    if (changed.length === 0) return;
    const fresh = configDrafts(next);
    setDrafts((current) => {
      const drafts = { ...current };
      for (const field of changed) drafts[field] = fresh[field];
      return drafts;
    });
    setConfigErrors((current) => {
      const errors = { ...current };
      for (const field of changed) errors[field] = null;
      return errors;
    });
  }, []);
  const readStatus = useCallback(() => rpc.call("status.get", null), [rpc]);
  const applyStatus = useCallback((next: PoolStatus) => {
    // The RPC returns fresh JSON objects. Share identical rows only when a reply lands,
    // keeping the comparison off the keystroke and drag paths.
    setStatus((previous) => {
      if (previous === null) return next;
      const accounts = next.accounts.map((account, index) => {
        const prior = previous.accounts[index];
        return prior?.id === account.id && JSON.stringify(prior) === JSON.stringify(account)
          ? prior
          : account;
      });
      return { ...next, accounts };
    });
    setStatusIsCached(false);
    setStatusLoadError(null);
  }, []);
  const failStatus = useCallback((loadError: unknown) => {
    setStatusLoadError(errorText(loadError));
  }, []);
  const { read: readStatusNow, refresh } = useStatusReader(readStatus, applyStatus, failStatus);
  const refreshConfig = useCallback(async () => {
    try {
      const next = await rpc.call("config.get", null);
      if (!mounted.current) return;
      applyConfig(next);
      setConfigLoadError(null);
    } catch (loadError) {
      if (mounted.current) setConfigLoadError(errorText(loadError));
    }
  }, [applyConfig, rpc]);
  useEffect(() => {
    mounted.current = true;
    const loadInitial = async () => {
      await Promise.all([readStatusNow(), refreshConfig()]);
    };
    void loadInitial();
    return () => {
      mounted.current = false;
    };
  }, [readStatusNow, refreshConfig]);
  useRealtime(ACCOUNT_POOL_ACCOUNTS_CHANGED, () => {
    void refresh();
  });
  useRealtime(ACCOUNT_POOL_CONFIG_CHANGED, () => {
    // Active badges depend on the account selection, so a change made elsewhere (CLI, another
    // window) re-reads status too.
    void Promise.all([refreshConfig(), refresh()]);
  });
  useEffect(() => {
    if (codexStep === null || loginDone !== null) return;
    const update = () =>
      setCountdown(Math.max(0, Math.ceil((codexStep.expiresAt - Date.now()) / 1_000)));
    update();
    const interval = window.setInterval(update, 1_000);
    return () => window.clearInterval(interval);
  }, [codexStep, loginDone]);
  useEffect(() => {
    if (codexStep === null || loginDone !== null) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let failures = 0;
    const poll = async () => {
      try {
        const result = await rpc.call("codexLogin.poll", {
          sessionId: codexStep.sessionId,
        });
        if (cancelled) return;
        failures = 0;
        setCodexPollNotice(null);
        if (result.status === "complete") {
          setLoginDone(result.account.label);
          setCodexStep(null);
          await refresh();
        } else if (result.status === "error") {
          setCodexStep(null);
          setLoginError(result.message);
        } else timer = setTimeout(() => void poll(), codexStep.intervalMs);
      } catch (pollError) {
        if (cancelled) return;
        if (Date.now() >= codexStep.expiresAt) {
          setCodexPollNotice(null);
          setCodexStep(null);
          setLoginError("The sign-in code expired before bb could confirm it.");
          return;
        }
        // A dropped connection is usually brief: keep the code alive and retry with backoff.
        failures += 1;
        const delayMs = Math.min(codexStep.intervalMs * 2 ** failures, 30_000);
        setCodexPollNotice(
          `Can't reach bb to check the sign-in (${errorText(pollError)}). Retrying in ${Math.ceil(delayMs / 1_000)}s…`,
        );
        timer = setTimeout(() => void poll(), delayMs);
      }
    };
    timer = setTimeout(() => void poll(), codexStep.intervalMs);
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [codexStep, loginDone, refresh, rpc]);
  const accounts = status?.accounts ?? [];
  const loginTarget =
    dialog?.kind === "claude-login" || dialog?.kind === "codex-login" ? dialog.target : null;
  const reloginId = loginTarget?.kind === "relogin" ? loginTarget.accountId : null;
  const reloginAccount = accounts.find((account) => account.id === reloginId) ?? null;
  const selectedAccount =
    dialog?.kind === "account" || dialog?.kind === "priority" || dialog?.kind === "remove"
      ? (accounts.find((account) => account.id === dialog.accountId) ?? null)
      : null;
  function markPending(key: string, target: boolean | null): void {
    setPending((current) => new Map(current).set(key, target));
  }
  function clearPending(key: string): void {
    setPending((current) => {
      const next = new Map(current);
      next.delete(key);
      return next;
    });
  }
  async function run(
    key: string,
    action: () => Promise<void>,
    target: boolean | null = null,
    surface: "action" | "login" = "action",
  ): Promise<void> {
    if (pending.has(key)) return;
    const setSurfaceError = surface === "login" ? setLoginError : setActionError;
    markPending(key, target);
    setSurfaceError(null);
    try {
      await action();
      // An account action holds its control until the new status lands, so a switch never shows
      // the old value; a sign-in step reads in the background and leaves the dialog free.
      if (surface === "login") void refresh();
      else await refresh();
    } catch (failure) {
      setSurfaceError(errorText(failure));
    } finally {
      clearPending(key);
    }
  }
  function switchValue(key: string, stored: boolean): boolean {
    return pending.get(key) ?? stored;
  }
  function accountPending(accountId: string): boolean {
    return ACCOUNT_ACTIONS.some((action) => pending.has(`${action}-${accountId}`));
  }
  function updateConfigDraft(field: ConfigField, value: string): void {
    setDrafts((current) => ({ ...current, [field]: value }));
    setConfigErrors((current) => ({ ...current, [field]: null }));
  }
  async function saveAccountSelection(next: AccountSelection): Promise<void> {
    if (config === null || configSaving || next === config.accountSelection) return;
    const previous = config;
    setConfig({ ...config, accountSelection: next });
    setAccountSelectionError(null);
    markPending("config-accountSelection", null);
    try {
      applyConfig(await rpc.call("config.set", { accountSelection: next }));
      // The Active pill depends on the selection, so re-read status with the new one.
      await refresh();
    } catch (saveError) {
      setConfig(previous);
      setAccountSelectionError(errorText(saveError));
    } finally {
      clearPending("config-accountSelection");
    }
  }
  async function saveConfigField(field: ConfigField): Promise<void> {
    if (config === null || configSaving) return;
    let update: AccountPoolConfigSetInput;
    if (field === "switchThreshold") {
      const raw = drafts.switchThreshold.trim();
      const percentValue = Number(raw);
      if (
        raw.length === 0 ||
        !Number.isFinite(percentValue) ||
        percentValue <= 0 ||
        percentValue > 100
      ) {
        setConfigErrors((current) => ({
          ...current,
          switchThreshold: "Enter a percent greater than 0 and at most 100.",
        }));
        return;
      }
      if (thresholdPercentText(config.switchThreshold) === thresholdPercentText(percentValue / 100))
        return;
      update = { switchThreshold: percentValue / 100 };
    } else {
      const value = drafts[field].trim();
      const validationError = httpUrlError(value);
      if (validationError !== null) {
        setConfigErrors((current) => ({
          ...current,
          [field]: validationError,
        }));
        return;
      }
      if (value === config[field]) return;
      update =
        field === "anthropicUpstreamBaseUrl"
          ? { anthropicUpstreamBaseUrl: value }
          : { codexUpstreamBaseUrl: value };
    }
    markPending(`config-${field}`, null);
    setConfigErrors((current) => ({ ...current, [field]: null }));
    try {
      applyConfig(await rpc.call("config.set", update));
    } catch (saveError) {
      setConfigErrors((current) => ({
        ...current,
        [field]: errorText(saveError),
      }));
    } finally {
      clearPending(`config-${field}`);
    }
  }
  async function startClaude(target: LoginTarget): Promise<void> {
    setDialog({ kind: "claude-login", target });
    setLoginDone(null);
    await run(
      "claude-login",
      async () => {
        const started = await rpc.call("login.start", target);
        setLoginStep(started);
        setPastedCode("");
      },
      null,
      "login",
    );
  }
  async function startCodex(target: LoginTarget): Promise<void> {
    setDialog({ kind: "codex-login", target });
    setLoginDone(null);
    setCodexPollNotice(null);
    await run(
      "codex-login",
      async () => {
        setCodexStep(await rpc.call("codexLogin.start", target));
      },
      null,
      "login",
    );
  }
  async function startLogin(provider: PoolProvider, target: LoginTarget): Promise<void> {
    if (provider === "claude") await startClaude(target);
    else await startCodex(target);
  }
  async function chooseAdd(provider: PoolProvider, choice: "login" | "api-key"): Promise<void> {
    if (choice === "login") {
      await startLogin(provider, NEW_LOGIN);
      return;
    }
    setDialog({ kind: "api-key" });
  }
  async function accountAction(
    account: AccountSummary,
    action: (typeof ACCOUNT_ACTIONS)[number],
  ): Promise<void> {
    if (action === "priority") {
      setPriority(String(account.priority));
      setDialog({ kind: "priority", accountId: account.id });
      return;
    }
    if (action === "remove") {
      setDialog({ kind: "remove", accountId: account.id });
      return;
    }
    if (action === "relogin") {
      await startLogin(account.provider, {
        kind: "relogin",
        accountId: account.id,
      });
      return;
    }
    await run(`${action}-${account.id}`, async () => {
      if (action === "toggle")
        await rpc.call(account.enabled ? "account.disable" : "account.enable", {
          id: account.id,
        });
      if (action === "refresh") await rpc.call("account.refreshUsage", { accountId: account.id });
    });
  }
  const onRowAction: typeof accountAction = useEvent(accountAction);
  const openAccount = useCallback(
    (accountId: string) => setDialog({ kind: "account", accountId }),
    [],
  );

  async function reorderAccounts(provider: PoolProvider, event: DragEndEvent): Promise<void> {
    if (pending.has(`order-${provider}`) || event.over === null) return;
    const ids = accounts
      .filter((account) => account.provider === provider)
      .map((account) => account.id);
    const from = ids.findIndex((id) => id === event.active.id);
    const to = ids.findIndex((id) => id === event.over?.id);
    if (from < 0 || to < 0 || from === to) return;
    const accountIds = arrayMove(ids, from, to);
    setOptimisticOrder({ provider, ids: accountIds });
    try {
      await run(`order-${provider}`, async () => {
        await rpc.call("account.reorder", { provider, accountIds });
      });
    } finally {
      setOptimisticOrder(null);
    }
  }
  function closeDialog(): void {
    if (dialog?.kind === "codex-login" && codexStep !== null)
      void rpc.call("codexLogin.cancel", { sessionId: codexStep.sessionId });
    setDialog(null);
    setLoginStep(null);
    setCodexStep(null);
    setLoginDone(null);
    setLoginError(null);
    setActionError(null);
    setCodexPollNotice(null);
  }
  const loadError =
    statusLoadError ?? (configLoadError === null ? null : `Settings: ${configLoadError}`);
  const hubHosts =
    status?.hosts.map((host) => host.hostName ?? host.hostId).join(", ") || "no machines";
  const parent = status?.parent ?? null;
  const proxying = parent !== null && parent.mode === "proxy";
  const priorityValid = priority.trim().length > 0 && Number.isInteger(Number(priority));
  return (
    <div data-bb-plugin="account-pool-plus" className="flex w-full flex-col gap-6">
      {parent === null ? null : (
        <div className="rounded-lg border border-border px-4 py-3">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-foreground">
                {proxying ? "Using the parent Account Pooler" : "Parent Account Pooler available"}
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                {parentBannerBody(parent)}
              </p>
            </div>
            <Switch
              checked={switchValue("parent-mode", proxying)}
              aria-label="Use the parent Account Pooler"
              onCheckedChange={(enabled) =>
                void run(
                  "parent-mode",
                  async () => {
                    await rpc.call("config.set", {
                      parentMode: enabled ? "proxy" : "isolate",
                    });
                  },
                  enabled,
                )
              }
            />
          </div>
        </div>
      )}
      <div
        className={proxying ? "flex flex-col gap-6 opacity-50" : "flex flex-col gap-6"}
        inert={proxying ? true : undefined}
      >
        {status === null ? (
          <Skeleton className="h-4 w-64 max-w-full" aria-hidden="true" />
        ) : (
          <p className="text-xs text-muted-foreground">
            Hub {status.accepting ? "accepting" : "not accepting"} · {status.inFlight} in flight ·
            used by {hubHosts}
            {statusIsCached
              ? statusLoadError === null
                ? " · refreshing…"
                : " · showing saved status, couldn't refresh"
              : null}
          </p>
        )}
        {loadError === null ? null : (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-md border border-destructive/40 bg-surface-destructive px-3 py-2 text-sm text-destructive-text"
          >
            <span className="min-w-0">Couldn&apos;t load the Account Pooler. {loadError}</span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void Promise.all([refresh(), refreshConfig()])}
            >
              Retry
            </Button>
          </div>
        )}
        {actionError === null || dialog !== null ? null : (
          <div
            role="alert"
            className="rounded-md border border-destructive/40 bg-surface-destructive px-3 py-2 text-sm text-destructive-text"
          >
            {actionError}
          </div>
        )}
        {status !== null && !statusIsCached && accounts.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border px-5 py-6 text-center">
            <h2 className="text-sm font-semibold text-foreground">No accounts in the pool</h2>
            <p className="mx-auto mt-1 max-w-lg text-xs leading-relaxed text-muted-foreground">
              Add a Claude or Codex account and threads will route through the pool. Your
              machine&apos;s own login keeps working until then.
            </p>
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              <Button size="sm" onClick={() => void startClaude(NEW_LOGIN)}>
                Sign in to Claude
              </Button>
              <Button size="sm" onClick={() => void startCodex(NEW_LOGIN)}>
                Sign in to Codex
              </Button>
            </div>
          </div>
        ) : null}
        <AccountSelectionCard
          config={config}
          saving={configSaving}
          error={accountSelectionError}
          onSelect={(next) => void saveAccountSelection(next)}
        />
        {PROVIDERS.map((provider) => {
          const serverAccounts = accounts.filter((account) => account.provider === provider.id);
          const order = optimisticOrder?.provider === provider.id ? optimisticOrder.ids : null;
          const providerAccounts =
            order !== null &&
            order.length === serverAccounts.length &&
            serverAccounts.every((account) => order.includes(account.id))
              ? order.flatMap((id) => serverAccounts.filter((account) => account.id === id))
              : serverAccounts;
          return (
            <SettingsSection
              key={provider.id}
              title={provider.title}
              description={provider.description}
              action={
                <div className="flex items-center gap-2">
                  <Switch
                    checked={switchValue(
                      `routing-${provider.id}`,
                      status?.routing[provider.id] ?? true,
                    )}
                    aria-label={`Route ${provider.title} threads`}
                    onCheckedChange={(enabled) =>
                      void run(
                        `routing-${provider.id}`,
                        async () => {
                          await rpc.call("routing.set", {
                            provider: provider.id,
                            enabled,
                          });
                        },
                        enabled,
                      )
                    }
                  />
                  <AddAccountMenu
                    provider={provider.id}
                    onChoose={(choice) => void chooseAdd(provider.id, choice)}
                  />
                </div>
              }
            >
              {status === null ? (
                <div aria-busy="true" className="flex flex-col gap-2 py-2.5">
                  <span className="sr-only">Loading…</span>
                  <Skeleton className="h-11 w-full" aria-hidden="true" />
                </div>
              ) : providerAccounts.length === 0 ? (
                <p className="py-2.5 text-sm text-subtle-foreground">No accounts yet.</p>
              ) : (
                <DndContext
                  sensors={sensors}
                  collisionDetection={closestCenter}
                  modifiers={accountDragModifiers}
                  onDragEnd={(event) => void reorderAccounts(provider.id, event)}
                >
                  <SortableAccounts accounts={providerAccounts}>
                    <div className="flex flex-col [&>div+div]:border-t [&>div+div]:border-border">
                      {providerAccounts.map((account) => (
                        <AccountRow
                          key={account.id}
                          account={account}
                          {...statusPresentation(account)}
                          lastUsed={
                            account.lastUsedAt === null ? null : relative(account.lastUsedAt)
                          }
                          threshold={threshold}
                          pending={accountPending(account.id)}
                          refreshing={statusIsCached || pending.has(`refresh-${account.id}`)}
                          reorderDisabled={
                            providerAccounts.length < 2 || pending.has(`order-${provider.id}`)
                          }
                          onAction={onRowAction}
                          onOpen={openAccount}
                        />
                      ))}
                    </div>
                  </SortableAccounts>
                </DndContext>
              )}
            </SettingsSection>
          );
        })}
        <Collapsible className="rounded-lg border border-border px-4">
          <CollapsibleTrigger className="flex w-full items-center gap-2 py-2.5 text-sm font-medium text-foreground max-md:pointer-coarse:min-h-11">
            <Icon
              name="ChevronRight"
              className="size-4 transition-transform [[data-state=open]>&]:rotate-90"
            />
            Advanced
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="flex flex-col border-t border-border [&>div+div]:border-t [&>div+div]:border-border">
              <ConfigFieldRow
                label="Anthropic upstream base URL"
                description="Where pooled Claude requests are sent. Change it only to test against a proxy."
                error={configErrors.anthropicUpstreamBaseUrl}
              >
                <Input
                  aria-label="Anthropic upstream base URL"
                  aria-invalid={configErrors.anthropicUpstreamBaseUrl === null ? undefined : true}
                  disabled={config === null || configSaving}
                  value={drafts.anthropicUpstreamBaseUrl}
                  onChange={(event) =>
                    updateConfigDraft("anthropicUpstreamBaseUrl", event.target.value)
                  }
                  onBlur={() => void saveConfigField("anthropicUpstreamBaseUrl")}
                  onKeyDown={(event) => {
                    if (isNonImeKey(event, "Enter")) event.currentTarget.blur();
                  }}
                />
              </ConfigFieldRow>
              <ConfigFieldRow
                label="Codex upstream base URL"
                description="Where pooled Codex requests are sent. Change it only to test against a proxy."
                error={configErrors.codexUpstreamBaseUrl}
              >
                <Input
                  aria-label="Codex upstream base URL"
                  aria-invalid={configErrors.codexUpstreamBaseUrl === null ? undefined : true}
                  disabled={config === null || configSaving}
                  value={drafts.codexUpstreamBaseUrl}
                  onChange={(event) =>
                    updateConfigDraft("codexUpstreamBaseUrl", event.target.value)
                  }
                  onBlur={() => void saveConfigField("codexUpstreamBaseUrl")}
                  onKeyDown={(event) => {
                    if (isNonImeKey(event, "Enter")) event.currentTarget.blur();
                  }}
                />
              </ConfigFieldRow>
              <ConfigFieldRow
                label="Quota switch threshold"
                description="How much of any usage limit an account can use before new conversations prefer other accounts. Past it, the account keeps serving its conversations until the provider refuses it."
                error={configErrors.switchThreshold}
              >
                <InputGroup>
                  <InputGroupInput
                    type="number"
                    inputMode="decimal"
                    min="1"
                    max="100"
                    step="1"
                    aria-label="Quota switch threshold"
                    aria-invalid={configErrors.switchThreshold === null ? undefined : true}
                    disabled={config === null || configSaving}
                    value={drafts.switchThreshold}
                    onChange={(event) => updateConfigDraft("switchThreshold", event.target.value)}
                    onBlur={() => void saveConfigField("switchThreshold")}
                    onKeyDown={(event) => {
                      if (isNonImeKey(event, "Enter")) event.currentTarget.blur();
                    }}
                  />
                  <InputGroupAddon align="inline-end">
                    <InputGroupText>%</InputGroupText>
                  </InputGroupAddon>
                </InputGroup>
              </ConfigFieldRow>
              <div className="flex items-start justify-between gap-4">
                <div className="py-2.5">
                  <div className="text-sm text-foreground">Machine tokens</div>
                  <div className="mt-0.5 text-xs text-muted-foreground">{hubHosts}</div>
                </div>
                <div className="flex flex-wrap justify-end gap-2 py-2.5">
                  {status?.hosts
                    .filter((host) => !isPluginPrincipal(host.hostId))
                    .map((host) => (
                      <Button
                        key={host.hostId}
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          void run(`rotate-${host.hostId}`, async () => {
                            await rpc.call("token.rotate", {
                              machine: host.hostId,
                            });
                          })
                        }
                      >
                        Rotate {host.hostName ?? host.hostId}
                      </Button>
                    ))}
                </div>
              </div>
            </div>
          </CollapsibleContent>
        </Collapsible>
      </div>
      <Dialog
        open={dialog !== null}
        onOpenChange={(open) => {
          if (!open) closeDialog();
        }}
      >
        {dialog?.kind === "account" && selectedAccount !== null ? (
          <AccountDialog
            account={selectedAccount}
            threshold={threshold}
            error={actionError}
            act={(action) => void accountAction(selectedAccount, action)}
          />
        ) : null}
        {dialog?.kind === "priority" && selectedAccount !== null ? (
          <DialogFrame
            title="Set priority"
            error={actionError}
            onSubmit={() => {
              if (!priorityValid || pending.has(`priority-${selectedAccount.id}`)) return;
              void run(`priority-${selectedAccount.id}`, async () => {
                await rpc.call("account.setPriority", {
                  accountId: selectedAccount.id,
                  priority: Number(priority),
                });
                setDialog(null);
              });
            }}
            footer={
              <>
                <span className="flex-1" />
                <Button type="button" variant="outline" onClick={closeDialog}>
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={!priorityValid || pending.has(`priority-${selectedAccount.id}`)}
                >
                  Save
                </Button>
              </>
            }
          >
            <p className="text-sm text-muted-foreground">
              Lower numbers come first in the failover order. Ties follow the order accounts were
              added. Existing conversations stay pinned.
            </p>
            <Input
              type="number"
              aria-label="Account priority"
              value={priority}
              onChange={(event) => setPriority(event.target.value)}
            />
          </DialogFrame>
        ) : null}
        {dialog?.kind === "api-key" ? (
          <DialogFrame
            title="Add an Anthropic API key"
            error={actionError}
            onSubmit={() => {
              if (apiKey.trim().length === 0 || pending.has("api-key")) return;
              void run("api-key", async () => {
                await rpc.call("account.add", {
                  provider: "claude",
                  apiKey: apiKey.trim(),
                  label: null,
                  priority: 100,
                });
                setApiKey("");
                setDialog(null);
              });
            }}
            footer={
              <>
                <span className="flex-1" />
                <Button type="button" variant="outline" onClick={closeDialog}>
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={apiKey.trim().length === 0 || pending.has("api-key")}
                >
                  Add API key
                </Button>
              </>
            }
          >
            <p className="text-sm text-muted-foreground">
              Metered fallback stored in the Account Pooler&apos;s protected secret directory.
            </p>
            <Input
              type="password"
              autoComplete="off"
              aria-label="Anthropic API key"
              placeholder="sk-ant-…"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
            />
          </DialogFrame>
        ) : null}
        {dialog?.kind === "remove" && selectedAccount !== null ? (
          <DialogFrame
            title={`Remove ${selectedAccount.label}?`}
            error={actionError}
            footer={
              <>
                <span className="flex-1" />
                <Button variant="outline" onClick={closeDialog}>
                  Cancel
                </Button>
                <Button
                  variant="destructive"
                  disabled={pending.has(`remove-${selectedAccount.id}`)}
                  onClick={() =>
                    void run(`remove-${selectedAccount.id}`, async () => {
                      await rpc.call("account.remove", {
                        id: selectedAccount.id,
                      });
                      setDialog(null);
                    })
                  }
                >
                  Remove
                </Button>
              </>
            }
          >
            <p className="text-sm text-muted-foreground">
              This deletes the account&apos;s secret file. Threads fall back to their machine login
              when no other pooled account is available.
            </p>
          </DialogFrame>
        ) : null}
        {dialog?.kind === "claude-login" ? (
          <LoginDialog
            provider="claude"
            relogin={reloginAccount}
            loginStep={loginStep}
            codexStep={null}
            loginDone={loginDone}
            pending={pending.has("claude-login") || pending.has("complete-claude")}
            pastedCode={pastedCode}
            countdown={0}
            error={loginError}
            close={closeDialog}
            openUrl={navigate.openUrl}
            setPastedCode={setPastedCode}
            complete={() =>
              void run(
                "complete-claude",
                async () => {
                  if (loginStep === null) return;
                  const added = await rpc.call("login.complete", {
                    sessionId: loginStep.sessionId,
                    pasted: pastedCode,
                  });
                  setLoginDone(added.label);
                  setLoginStep(null);
                },
                null,
                "login",
              )
            }
            restart={() => void startClaude(dialog.target)}
            addAnother={() => void startClaude(NEW_LOGIN)}
          />
        ) : null}
        {dialog?.kind === "codex-login" ? (
          <LoginDialog
            provider="codex"
            relogin={reloginAccount}
            loginStep={null}
            codexStep={codexStep}
            loginDone={loginDone}
            pending={pending.has("codex-login")}
            pastedCode=""
            countdown={countdown}
            notice={codexPollNotice}
            error={loginError}
            close={closeDialog}
            openUrl={navigate.openUrl}
            setPastedCode={() => {}}
            complete={() => {}}
            restart={() => void startCodex(dialog.target)}
            addAnother={() => void startCodex(NEW_LOGIN)}
          />
        ) : null}
      </Dialog>
    </div>
  );
}

function AccountDialog({
  account,
  threshold,
  error,
  act,
}: {
  account: AccountSummary;
  threshold: number;
  error: string | null;
  act: (action: "toggle" | "refresh" | "relogin" | "remove") => void;
}) {
  const windows = displayWindows(account);
  const providerId = account.provider === "claude" ? account.accountUuid : account.codexAccountId;
  return (
    <DialogFrame
      title={account.label}
      className="sm:max-w-xl"
      error={error}
      footerClassName="max-sm:flex-col"
      footer={
        <>
          <Button size="sm" variant="outline" onClick={() => act("toggle")}>
            {account.enabled ? "Disable" : "Enable"}
          </Button>
          <Button size="sm" variant="outline" onClick={() => act("refresh")}>
            Refresh usage
          </Button>
          {account.kind === "oauth" ? (
            <Button size="sm" variant="outline" onClick={() => act("relogin")}>
              Sign in again
            </Button>
          ) : null}
          <span className="flex-1" />
          <Button
            size="sm"
            variant="ghost"
            className="text-destructive-text"
            onClick={() => act("remove")}
          >
            Remove
          </Button>
        </>
      }
    >
      <div className="flex items-center gap-2">
        <SettingsBadge>{tier(account)}</SettingsBadge>
        <ActiveBadge active={account.active} />
        <SettingsBadge>{statusPresentation(account).label}</SettingsBadge>
      </div>
      <div className="flex flex-col gap-4">
        {windows.length === 0 ? (
          <div className="text-sm text-muted-foreground">No usage limits observed yet.</div>
        ) : (
          windows.map((window) => (
            <QuotaDetail
              key={window.key}
              label={window.long}
              quota={window.quota}
              threshold={threshold}
            />
          ))
        )}
        {modelFamilySchema.options.flatMap((family) =>
          account.familyWeekly[family] === null
            ? []
            : [
                <QuotaDetail
                  key={family}
                  label={FAMILY_LABELS[family]}
                  quota={account.familyWeekly[family]}
                  threshold={threshold}
                />,
              ],
        )}
      </div>
      <dl className="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-2 border-t border-border pt-4 text-sm">
        {account.email === null ? null : (
          <>
            <dt className="text-muted-foreground">Email</dt>
            <dd className="break-all">{account.email}</dd>
          </>
        )}
        <dt className="text-muted-foreground">Kind</dt>
        <dd>
          {account.kind === "oauth"
            ? `OAuth · ${account.provider === "claude" ? "claude.ai" : "ChatGPT"}`
            : "API key"}
        </dd>
        <dt className="text-muted-foreground">Priority</dt>
        <dd>{account.priority}</dd>
        <dt className="text-muted-foreground">Last used</dt>
        <dd>
          {account.lastUsedAt === null
            ? "Never"
            : `${relative(account.lastUsedAt)}${account.lastUsedHostName === null ? "" : ` · ${account.lastUsedHostName}`}`}
        </dd>
        <dt className="text-muted-foreground">Usage refreshed</dt>
        <dd>{account.observedAt === null ? "Never" : relative(account.observedAt)}</dd>
        {providerId === null || providerId === undefined ? null : (
          <>
            <dt className="text-muted-foreground">Account id</dt>
            <dd className="font-mono text-xs">{`${providerId.slice(0, 4)}…${providerId.slice(-4)}`}</dd>
          </>
        )}
      </dl>
    </DialogFrame>
  );
}

function LoginError({ message, restart }: { message: string; restart: () => void }) {
  return (
    <p className="text-sm text-destructive-text">
      {message.replace(/\s*Start again\.$/u, "")}{" "}
      <Button
        type="button"
        variant="link"
        size="sm"
        className="h-auto p-0 align-baseline text-sm text-foreground underline underline-offset-4"
        onClick={restart}
      >
        Start again
      </Button>
    </p>
  );
}

// oxlint-disable-next-line complexity/complexity -- one settings page or dialog state machine; splitting it is a separate refactor
function LoginDialog({
  provider,
  relogin,
  loginStep,
  codexStep,
  loginDone,
  pending,
  pastedCode,
  countdown,
  notice = null,
  error,
  close,
  openUrl,
  setPastedCode,
  complete,
  restart,
  addAnother,
}: {
  provider: PoolProvider;
  relogin: AccountSummary | null;
  loginStep: OAuthLoginStart | null;
  codexStep: CodexDeviceLoginStart | null;
  loginDone: string | null;
  pending: boolean;
  pastedCode: string;
  countdown: number;
  /** A recoverable problem the dialog is already retrying, such as a dropped poll. */
  notice?: string | null;
  error: string | null;
  close: () => void;
  openUrl: (url: string) => boolean;
  setPastedCode: (value: string) => void;
  complete: () => void;
  restart: () => void;
  addAnother: () => void;
}) {
  const name = provider === "claude" ? "Claude" : "Codex";
  const isManualCode = provider === "claude";
  const url = provider === "claude" ? loginStep?.authorizeUrl : codexStep?.verificationUri;
  const hasStep = provider === "claude" ? loginStep !== null : codexStep !== null;
  return (
    <DialogFrame
      title={relogin === null ? `Sign in to ${name}` : `Sign in again to ${relogin.label}`}
      className="sm:max-w-xl"
      footer={
        loginDone !== null ? (
          <>
            <span className="flex-1" />
            {relogin === null ? (
              <Button variant="outline" onClick={addAnother}>
                Add another
              </Button>
            ) : null}
            <Button onClick={close}>Done</Button>
          </>
        ) : isManualCode ? (
          <>
            <span className="flex-1" />
            <Button
              disabled={!hasStep || pastedCode.trim().length === 0 || pending || error !== null}
              onClick={complete}
            >
              Complete
            </Button>
          </>
        ) : null
      }
    >
      <StepIndicator step={loginDone !== null ? 3 : url === undefined ? 1 : 2} />
      {loginDone !== null ? (
        relogin === null ? (
          <div>
            <h3 className="text-base font-semibold">Connected {loginDone}</h3>
            <p className="mt-1 text-sm text-muted-foreground">
              {`${name} threads on every machine now route through this account. Usage refreshes in the background.`}
            </p>
          </div>
        ) : (
          <div>
            <h3 className="text-base font-semibold">Signed in again to {loginDone}</h3>
            <p className="mt-1 text-sm text-muted-foreground">
              Its priority, enabled state, and pinned conversations are unchanged.
            </p>
          </div>
        )
      ) : url === undefined ? (
        error !== null ? (
          <LoginError message={error} restart={restart} />
        ) : (
          <p className="text-sm text-muted-foreground">Starting sign-in…</p>
        )
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            {relogin === null ? null : `Sign in as ${relogin.email ?? relogin.label}. `}
            {provider === "claude"
              ? "Sign in at claude.ai, then paste the code from the final page."
              : "Open the verification page, sign in to ChatGPT, and enter this code."}
          </p>
          {codexStep === null ? null : <UserCodeBlock userCode={codexStep.userCode} />}
          <AuthorizationUrlRow name={name} url={url} openUrl={openUrl} />
          {isManualCode ? (
            <>
              <Input
                aria-label={`${name} authorization code`}
                placeholder="Paste code#state here"
                value={pastedCode}
                onChange={(event) => setPastedCode(event.target.value)}
              />
              {error === null ? null : <LoginError message={error} restart={restart} />}
            </>
          ) : (
            <>
              <p className="text-center text-sm text-muted-foreground">
                Waiting for you to authorize… expires in {Math.floor(countdown / 60)}:
                {String(countdown % 60).padStart(2, "0")}
              </p>
              <p aria-live="polite" className="text-center text-sm text-warning-text empty:hidden">
                {notice}
              </p>
              {error === null ? null : <LoginError message={error} restart={restart} />}
            </>
          )}
        </>
      )}
    </DialogFrame>
  );
}

import { z } from "zod";
import type { AccountExtras } from "./extras.ts";
import type { MenuBarPick } from "./smallest-scope.ts";

/** JavaScript Date's supported epoch range also keeps native countdowns representable. */
export const timestampSchema = z.number().min(-8.64e15).max(8.64e15).nullable().catch(null);

const quotaSchema = z.object({
  utilization: z.number().nullable(),
  resetAt: timestampSchema,
});

/**
 * The slice of Account Pooler's `AccountSummary` (bb `plugins/account-pool/src/contracts.ts`)
 * this plugin reads. Unknown fields are stripped, so new pool fields never break the parse.
 * `utilization` is a 0..1 fraction; every timestamp is epoch milliseconds.
 */
const accountSummarySchema = z.object({
  id: z.string(),
  provider: z.string(),
  label: z.string(),
  email: z.string().nullable(),
  codexAccountId: z.string().optional(),
  subscriptionType: z.string().nullable(),
  rateLimitTier: z.string().nullable(),
  enabled: z.boolean(),
  priority: z.number().int().catch(0),
  lastUsedAt: timestampSchema,
  familyWeekly: z.record(z.string(), quotaSchema.nullable()),
  limitWindows: z.array(
    quotaSchema.extend({
      slot: z.string(),
      windowMinutes: z.number().int().positive().nullable().catch(null),
      /** The provider's verdict: "rejected" means this window refuses requests. */
      status: z.string().nullable().optional().catch(null),
    }),
  ),
  /** An account-wide stop no window explains, such as a Codex spend control. */
  usageRestriction: z
    .object({ reason: z.string(), resetAt: timestampSchema })
    .nullable()
    .optional()
    .catch(null),
  observedAt: timestampSchema,
  heldUntil: timestampSchema,
  error: z.string().nullable(),
  inFlight: z.number().int().min(0).catch(0),
  /**
   * Whether the pool would start a new conversation on this account (bb 0.52+,
   * `plugins/account-pool/src/hub.ts` `newConversationAccounts`). Absent before 0.52.
   */
  active: z.boolean().optional().catch(undefined),
  status: z.enum(["disabled", "ready", "held", "exhausted", "error"]),
});

export const accountListSchema = z
  .array(accountSummarySchema)
  .refine(
    (accounts) => new Set(accounts.map((account) => account.id)).size === accounts.length,
    "Duplicate account identities",
  );
export type AccountSummary = z.infer<typeof accountSummarySchema>;

/** One usage lane as the menu shows it: "Session 52% left · Resets in 3h 12m". */
export interface MenuWindow {
  label: string;
  usedPercent: number;
  resetAt: number | null;
  /** Null when the provider reported a window without its length. */
  windowMinutes: number | null;
  /** The model a per-model weekly limit applies to. Null for the shared limits. */
  model: string | null;
  /** Optional pool heading when an account reports separate model groups (e.g. Antigravity). */
  group?: string | null;
  /** The provider reports this limit hit, whatever its percent says (Antigravity). */
  blocked?: boolean;
  /**
   * The pool's last verdict refused requests on this window. Codex's usage endpoint
   * sets it on every window at once, so it names a limit only when one window has it.
   */
  rejected?: boolean;
  /** The provider says this limit does not currently apply (agy `disabled`), so the menu bar skips it. */
  inactive?: boolean;
}

/** A stop the pool reports for the whole account. Only an exhausted account shows it. */
export interface MenuRestriction {
  /** "spend limit reached"; null for a reason this plugin does not know. */
  reached: string | null;
  resetAt: number | null;
}

export interface MenuAccount {
  id: string;
  /** Right-aligned header identity: the email, or the pool label when there is none. */
  identity: string;
  plan: string | null;
  status: AccountSummary["status"];
  /**
   * Exhausted accounts only: the first window reset after the pool reported `status`.
   * A reset may lift the status, so it holds only until then. Null when no reset was due.
   */
  statusUntil?: number | null;
  /** Exhausted accounts only: an account-wide stop the pool reports. */
  restriction?: MenuRestriction | null;
  /** The best observable guess at the pool's active account. It drives the menu bar percent. */
  current: boolean;
  /**
   * The enabled account used most recently, which earns the "Last used" badge. Sources
   * without a use history leave it out, and the badge follows `current`.
   */
  lastUsed?: boolean;
  /** The pool's last recorded use. Null when unknown (built-in fallback, or never used). */
  lastUsedAt: number | null;
  observedAt: number | null;
  heldUntil: number | null;
  error: string | null;
  inFlight: number;
  windows: MenuWindow[];
}

/** The providers the Codex and Claude source reads. Antigravity is read apart. */
export type SourceProviderId = "codex" | "claude";

export interface MenuProvider<
  Id extends SourceProviderId | "antigravity" = SourceProviderId | "antigravity",
> {
  id: Id;
  name: string;
  accounts: MenuAccount[];
  /**
   * This provider's own read failure: Antigravity, which is read apart, or a built-in
   * source that could not be listed. With no accounts, it was never read.
   */
  error?: string | null;
  /** Its first read has not answered, so whether it has an account is unknown. */
  reading?: true;
}

/** A menu account joined with its observed extras and menu bar pick: what the helper decodes. */
export type SnapshotAccount = MenuAccount &
  AccountExtras & {
    menuBar: MenuBarPick;
    /** The first extras read has not answered, so null extras mean unknown rather than none. */
    extrasReading?: true;
    /** One line naming the extras that could not be read and have no earlier reading. */
    extrasError?: string;
  };

/**
 * Everything the native helper renders. Mirrored by `struct Snapshot` in
 * native/UsageBar.swift, which requires every non-optional field. A Mac can run an older
 * or newer helper than this server, so only add optional fields.
 * test/wire.test.ts decodes real snapshots with the helper.
 */
export interface MenuSnapshot {
  providers: (Omit<MenuProvider, "accounts"> & {
    accounts: SnapshotAccount[];
    /**
     * Why this provider's last read failed, shown dimmed like CodexBar's stale state:
     * the provider's own error, else the source's for Codex and Claude.
     */
    error: string | null;
  })[];
  /** The Codex and Claude source's error. Tests read it; the helper reads the per-provider copy. */
  error: string | null;
}

const PROVIDERS = [
  { id: "codex", name: "Codex" },
  { id: "claude", name: "Claude" },
] as const;

const WINDOW_LABELS: Record<number, string> = { 300: "Session", 1440: "Daily", 10080: "Weekly" };
export const WEEK_MINUTES = 10080;

/** 0..1 → 0..100, rounded to hundredths so 0.58 reads 58 rather than 57.99…. */
export function percent(utilization: number): number {
  return Math.min(100, Math.max(0, Math.round(utilization * 10_000) / 100));
}

/** Shortest window first; a window of unknown length goes last. */
export function byWindowLength(left: MenuWindow, right: MenuWindow): number {
  return (
    (left.windowMinutes ?? Number.POSITIVE_INFINITY) -
    (right.windowMinutes ?? Number.POSITIVE_INFINITY)
  );
}

function windowLabel(minutes: number): string {
  const named = WINDOW_LABELS[minutes];
  if (named !== undefined) return named;
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/**
 * Codex reports up to two header or usage-endpoint windows, normally a session and a
 * weekly one. A window can arrive without its length; it keeps its slot name then.
 * An unknown-length window at 0% carries no information (the pool's placeholder
 * after a header names a reset but no window), so it is skipped.
 */
function codexWindows(account: AccountSummary): MenuWindow[] {
  return account.limitWindows
    .flatMap((window) => {
      const { utilization, windowMinutes } = window;
      if (utilization === null || (windowMinutes === null && utilization === 0)) return [];
      return [
        withVerdict(window, {
          label: windowMinutes === null ? capitalize(window.slot) : windowLabel(windowMinutes),
          usedPercent: percent(utilization),
          resetAt: window.resetAt,
          windowMinutes,
          model: null,
        }),
      ];
    })
    .sort(byWindowLength);
}

/** Marks a window the pool's verdict refuses, the way the pool's `isRefusedWindow` reads it. */
function withVerdict(
  window: AccountSummary["limitWindows"][number],
  menuWindow: MenuWindow,
): MenuWindow {
  return window.status?.toLowerCase() === "rejected"
    ? { ...menuWindow, rejected: true }
    : menuWindow;
}

/** What each pool restriction stops (bb `plugins/account-pool/src/codex-adapter.ts`). */
const RESTRICTIONS: Record<string, string> = {
  spend_control_reached: "spend limit reached",
  workspace_owner_credits_depleted: "workspace credits used up",
  workspace_member_credits_depleted: "workspace credits used up",
  workspace_owner_usage_limit_reached: "workspace usage limit reached",
  workspace_member_usage_limit_reached: "workspace usage limit reached",
};

/** The pool keeps a restriction past its reset, so one that has passed by the read names nothing. */
function restriction(account: AccountSummary, now: number): MenuRestriction | null {
  const stop = account.usageRestriction;
  if (stop == null || (stop.resetAt !== null && stop.resetAt <= now)) return null;
  return { reached: RESTRICTIONS[stop.reason] ?? null, resetAt: stop.resetAt };
}

/**
 * Claude reports the shared 7d window, then per-model weekly windows. Claude no longer
 * enforces a session limit, so the pool's leftover 5h reading is not shown.
 */
function claudeWindows(account: AccountSummary): MenuWindow[] {
  const windows: MenuWindow[] = [];
  const weekly = account.limitWindows.find((window) => window.windowMinutes === WEEK_MINUTES);
  if (weekly !== undefined && weekly.utilization !== null) {
    windows.push(
      withVerdict(weekly, {
        label: "Weekly",
        usedPercent: percent(weekly.utilization),
        resetAt: weekly.resetAt,
        windowMinutes: WEEK_MINUTES,
        model: null,
      }),
    );
  }
  for (const [family, quota] of Object.entries(account.familyWeekly)) {
    if (quota === null || quota.utilization === null) continue;
    windows.push({
      label: `${capitalize(family)} weekly`,
      usedPercent: percent(quota.utilization),
      resetAt: quota.resetAt,
      windowMinutes: WEEK_MINUTES,
      model: family,
    });
  }
  return windows;
}

/** "default_claude_max_20x" → "20x", so a Max plan reads "Max 20x" like CodexBar's. */
function planName(account: AccountSummary): string | null {
  if (account.subscriptionType === null) return null;
  const multiplier = account.rateLimitTier?.match(/_(\d+x)$/)?.[1];
  const plan = capitalize(account.subscriptionType);
  return multiplier === undefined ? plan : `${plan} ${multiplier}`;
}

/**
 * The pool's own answer when it gives one: the enabled account it marks `active`, the
 * first by priority when `spread` marks several. `accounts` is already in priority order.
 * Under `stay` the pool keeps a disabled account's `active` mark, but never routes to it.
 *
 * Before bb 0.52 the pool sends no `active` flag, and under `stay` before first use
 * it marks none, so the guess stands in: the pool keeps routing to its current
 * fallback until that account is unavailable, and affinity can pin threads elsewhere.
 * An account with requests in flight is in use now. Otherwise the latest recorded
 * use stands in, though the pool throttles `lastUsedAt` writes to once a minute.
 * Before any use, the first enabled account in priority order stands in.
 */
function currentAccountId(accounts: AccountSummary[]): string | null {
  const enabled = accounts.filter((account) => account.enabled);
  const active = enabled.find((account) => account.active === true);
  if (active !== undefined) return active.id;
  const busy = enabled.filter((account) => account.inFlight > 0);
  const candidates = busy.length > 0 ? busy : enabled;
  let current = candidates[0] ?? null;
  for (const account of candidates) {
    if ((account.lastUsedAt ?? -1) > (current?.lastUsedAt ?? -1)) current = account;
  }
  return current?.id ?? null;
}

/** The enabled account with the latest recorded use; the first by priority on a tie. */
function lastUsedAccountId(accounts: AccountSummary[]): string | null {
  let last: AccountSummary | null = null;
  for (const account of accounts) {
    if (!account.enabled || account.lastUsedAt === null) continue;
    if (last === null || account.lastUsedAt > (last.lastUsedAt ?? -1)) last = account;
  }
  return last?.id ?? null;
}

/**
 * The first reset after `now` among the windows the pool's status reads, the hidden
 * Claude session included. It stays the same across reads until that reset passes.
 */
function nextReset(account: AccountSummary, now: number): number | null {
  const resets = account.limitWindows.flatMap(({ resetAt }) =>
    resetAt !== null && resetAt > now ? [resetAt] : [],
  );
  return resets.length > 0 ? Math.min(...resets) : null;
}

/** `now` is the read time, when the pool computed each account's status. */
export function poolProviders(
  accounts: AccountSummary[],
  now = Date.now(),
): MenuProvider<SourceProviderId>[] {
  return PROVIDERS.flatMap(({ id, name }) => {
    const owned = accounts
      .filter((account) => account.provider === id)
      .sort((left, right) => left.priority - right.priority);
    if (owned.length === 0) return [];
    const currentId = currentAccountId(owned);
    const lastUsedId = lastUsedAccountId(owned);
    return [
      {
        id,
        name,
        accounts: owned.map((account) => ({
          id: account.id,
          identity: account.email ?? account.label,
          plan: planName(account),
          status: account.status,
          // Only an exhausted account reads these, so others send constants and skip redraws.
          statusUntil: account.status === "exhausted" ? nextReset(account, now) : null,
          restriction: account.status === "exhausted" ? restriction(account, now) : null,
          current: account.id === currentId,
          lastUsed: account.id === lastUsedId,
          lastUsedAt: account.lastUsedAt,
          observedAt: account.observedAt,
          heldUntil: account.heldUntil,
          error: account.error,
          inFlight: account.inFlight,
          windows: id === "codex" ? codexWindows(account) : claudeWindows(account),
        })),
      },
    ];
  });
}

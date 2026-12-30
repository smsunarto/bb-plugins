import { z } from "zod";
import type { AccountsView, Kv } from "./antigravity-accounts.ts";
import type { ModelGroup, UsageReading } from "./antigravity-usage.ts";

const groupSchema = z.enum(["gemini", "claude-gpt"]);
const reasonSchema = z.enum(["ran-out", "reset", "sign-in", "order"]);
type SwitchReason = z.output<typeof reasonSchema>;

/**
 * The facts automatic switching decides on, kept across restarts. The order and
 * the account picked by hand are in the accounts store. A damaged field falls
 * back on its own, to a fresh value each time, and a damaged `enabled` to off.
 */
const stateSchema = z.object({
  enabled: z.boolean().catch(false),
  /** Until when each account is out, per model group (epoch ms). A time that has passed counts as reset. */
  out: z.record(z.string(), z.partialRecord(groupSchema, z.number())).catch(() => ({})),
  /** Accounts whose saved sign-in agy refused. */
  refused: z.array(z.string()).catch(() => []),
  last: z.object({ at: z.number(), to: z.string(), reason: reasonSchema }).nullable().catch(null),
  /** The account each running turn started on, by thread. */
  turns: z.record(z.string(), z.string()).catch(() => ({})),
  /** The model group of the latest Antigravity turn. */
  group: groupSchema.catch("gemini"),
});
export type SwitchState = z.output<typeof stateSchema>;

const KV_KEY = "antigravity-auto-switch";
const MINUTE = 60_000;
/** The shortest time an account is out, so a wrong reset time can't switch back and forth. */
const MIN_OUT_MS = 10 * MINUTE;
/** agy's longest limit is weekly. */
const MAX_OUT_MS = 8 * 24 * 60 * MINUTE;

export async function loadSwitchState(kv: Kv): Promise<SwitchState> {
  const stored = await kv.get(KV_KEY);
  const parsed = stateSchema.safeParse(stored === undefined ? { enabled: true } : stored);
  return parsed.success ? parsed.data : stateSchema.parse({});
}

export const saveSwitchState = (kv: Kv, state: SwitchState) => kv.set(KV_KEY, state);

/** Record that `account` has nothing left for `group` until `until`. */
function setOut(
  state: SwitchState,
  account: string,
  group: ModelGroup,
  until: number,
  now: number,
): void {
  const back = Math.min(Math.max(until, now + MIN_OUT_MS), now + MAX_OUT_MS);
  state.out[account] = { ...state.out[account], [group]: back };
}

/** Until when `account` is out for any of `groups`; null when it isn't. */
export function outUntil(
  state: SwitchState,
  account: string,
  groups: readonly ModelGroup[],
  now: number,
): number | null {
  const until = Math.max(...groups.map((group) => state.out[account]?.[group] ?? 0));
  return until > now ? until : null;
}

/** Whether `account` can take `groups`: its sign-in works, and it isn't out. */
export const usable = (
  state: SwitchState,
  account: string,
  groups: readonly ModelGroup[],
  now: number,
) => !state.refused.includes(account) && outUntil(state, account, groups, now) === null;

/**
 * The model groups an account has to serve: those of the turns in use and the
 * one about to start, or the latter's alone when no account has them all. With
 * neither, the latest turn's.
 */
export function groupsToServe(
  state: SwitchState,
  order: readonly string[],
  inUse: ReadonlyArray<{ group: ModelGroup | null }>,
  starting: ModelGroup | null,
  now: number,
): ModelGroup[] {
  const all = [...new Set([...inUse.map((turn) => turn.group), starting])].filter(
    (group) => group !== null,
  );
  if (all.length === 0) return [state.group];
  const served = order.some((account) => usable(state, account, all, now));
  return served || starting === null ? all : [starting];
}

/**
 * The account to use: the one picked by hand while it is usable, else the first
 * usable one in the order, else the current one. Nothing else decides.
 */
export function chooseAccount(
  state: SwitchState,
  accounts: { order: readonly string[]; picked: string | null; current: string },
  groups: readonly ModelGroup[],
  now: number,
): string {
  const ready = accounts.order.filter((account) => usable(state, account, groups, now));
  if (accounts.picked !== null && ready.includes(accounts.picked)) return accounts.picked;
  return ready[0] ?? accounts.current;
}

export function switchReason(
  state: SwitchState,
  from: string,
  to: string,
  groups: readonly ModelGroup[],
  now: number,
): SwitchReason {
  if (state.refused.includes(from)) return "sign-in";
  if (outUntil(state, from, groups, now) !== null) return "ran-out";
  return groups.some((group) => state.out[to]?.[group] !== undefined) ? "reset" : "order";
}

/** Take in what agy said about `account`. An unreadable answer changes nothing. */
export function recordReading(
  state: SwitchState,
  account: string,
  reading: UsageReading,
  now: number,
): void {
  if (reading.status === "unknown") return;
  state.refused = state.refused.filter((email) => email !== account);
  if (reading.status === "signed-out") {
    state.refused.push(account);
    return;
  }
  for (const group of groupSchema.options) {
    const until = reading.spentUntil[group];
    if (until === null) delete state.out[account]?.[group];
    else if (until !== undefined) setOut(state, account, group, until, now);
  }
}

/** Take in what stopped a turn on `account`. A quota stop for an unknown group says nothing. */
export function recordStop(
  state: SwitchState,
  account: string,
  stop: { signedOut: boolean; backAt: number | null; group: ModelGroup | null },
  now: number,
): void {
  if (stop.signedOut) return recordReading(state, account, { status: "signed-out" }, now);
  if (stop.group === null) return;
  // agy's countdown is for one limit; a reading may know of a later one.
  const known = state.out[account]?.[stop.group] ?? 0;
  setOut(state, account, stop.group, Math.max(stop.backAt ?? 0, known), now);
}

/** Drop the times that have passed. */
export function dropResets(state: SwitchState, now: number): void {
  for (const out of Object.values(state.out)) {
    for (const group of groupSchema.options) if ((out[group] ?? now) <= now) delete out[group];
  }
}

/** Drop what stands against an account, so it is tried again. */
export function forget(state: SwitchState, account: string): void {
  delete state.out[account];
  state.refused = state.refused.filter((email) => email !== account);
  if (state.last?.to === account) state.last = null;
}

export type AutoSwitchView = {
  enabled: boolean;
  /** The latest automatic switch, while its account is still the active one. */
  lastSwitch: { at: number; reason: SwitchReason } | null;
  /** When the first account is back, while none can be used. */
  allOutUntil: number | null;
  /** Per account: when its spent quota is back, and whether agy refused its sign-in. */
  accounts: Map<string, { outUntil: number | null; signInFailed: boolean }>;
};

export function switchView(state: SwitchState, view: AccountsView, now: number): AutoSwitchView {
  const { enabled, last, group, refused } = state;
  const accounts = view.accounts.map(({ email }) => ({
    email,
    outUntil: outUntil(state, email, [group], now),
    signInFailed: refused.includes(email),
  }));
  const times = accounts.flatMap((account) =>
    account.signInFailed ? [] : (account.outUntil ?? []),
  );
  const noneLeft = accounts.every((account) => account.signInFailed || account.outUntil !== null);
  return {
    enabled,
    lastSwitch:
      last !== null && last.to === view.active ? { at: last.at, reason: last.reason } : null,
    allOutUntil: noneLeft && times.length > 0 ? Math.min(...times) : null,
    accounts: new Map(accounts.map(({ email, ...account }) => [email, account])),
  };
}

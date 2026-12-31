/**
 * The snooze lifecycle, as pure functions over stored rows.
 *
 * This state lives in the PLUGIN's own database, never on bb's thread. That
 * keeps a plugin concept out of bb's schema and out of the host-daemon
 * protocol, and uninstalling the plugin takes that database with it.
 */

import type { PluginSidebarThread } from "@get-bb/plugin-sdk";
import { heldReason } from "./held.ts";

const RUNNING_RUNTIME_STATUSES = new Set<PluginSidebarThread["runtimeStatus"]>([
  "active",
  "provisioning",
  "starting",
  "stopping",
]);

/**
 * Whether the next move is the agent's: a turn runs, or is held in line. A
 * command can outlive its turn indefinitely, for example a preview server.
 */
export function isThreadWorking(thread: PluginSidebarThread): boolean {
  if (heldReason(thread) !== undefined) return true;
  const { activity, indicator, runtimeStatus } = thread;
  if (activity.workflows > 0 || activity.backgroundAgents > 0 || activity.planMode > 0) return true;
  if (indicator === "runtime" || RUNNING_RUNTIME_STATUSES.has(runtimeStatus)) return true;
  // BB also reports working-draft for a draft plus just a background command.
  return activity.backgroundCommands === 0 && indicator === "working-draft";
}

/** A snoozed thread. A thread with no row is not snoozed. */
export interface ThreadLifecycleRow {
  threadId: string;
  /** Wake time. */
  snoozedUntil: number;
  /** When the snooze was set; activity after this wakes the thread early. */
  snoozedAt: number;
}

/** The activity signals that outrank a user's parking decision. */
export interface ThreadActivitySignals {
  hasPendingInteraction: boolean;
  /** Any live work: runtime, workflows, background agents, plan. */
  isWorking: boolean;
  /** Newest attention timestamp bb reports for the thread. */
  latestAttentionAt: number;
}

export type ThreadShelf = "active" | "snoozed";

export function canPark(signals: ThreadActivitySignals): boolean {
  return !signals.hasPendingInteraction && !signals.isWorking;
}

/**
 * Which shelf a thread belongs on right now.
 *
 * Live work and a raised hand always win, so a snoozed thread that starts
 * working or asks a question comes straight back.
 */
export function resolveShelf(
  row: ThreadLifecycleRow | undefined,
  signals: ThreadActivitySignals,
  now: number,
): ThreadShelf {
  if (row === undefined) return "active";
  if (!canPark(signals)) return "active";

  // A timer that has elapsed wakes the thread; so does anything that
  // happened after the snooze was set.
  const wokeOnTimer = row.snoozedUntil <= now;
  const wokeOnActivity = signals.latestAttentionAt > row.snoozedAt;
  return wokeOnTimer || wokeOnActivity ? "active" : "snoozed";
}

/**
 * A snooze or wake this window made, as it draws before the backend's read
 * confirms it. `snooze` null is a wake.
 */
export interface LifecyclePrediction {
  threadIds: readonly string[];
  snooze: { snoozedUntil: number; snoozedAt: number } | null;
}

/**
 * The stored rows with one prediction on top. Pure: bb replays it over every
 * newer read until one taken after the write lands.
 */
export function predictLifecycleRows(
  rows: readonly ThreadLifecycleRow[],
  { threadIds, snooze }: LifecyclePrediction,
): ThreadLifecycleRow[] {
  const family = new Set(threadIds);
  const others = rows.filter((row) => !family.has(row.threadId));
  if (snooze === null) return others;
  return [...others, ...threadIds.map((threadId) => ({ threadId, ...snooze }))];
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * Compact "wakes in" label: "5m", "32h", "3d". Minutes round up so a snooze
 * never reads "0m" while the thread is still hidden.
 *
 * Hours run up to two days, so a "tomorrow, 9:00 AM" snooze set before 9:00
 * — more than 24 hours out — reads "32h", not a "2d" that contradicts the
 * toast. Past that, whole days round down: 60 hours is "2d", never "3d".
 */
export function snoozeWakeLabel(snoozedUntil: number, now: number): string {
  const remaining = snoozedUntil - now;
  if (remaining <= 0) return "now";
  if (remaining < HOUR_MS) {
    return `${Math.max(1, Math.ceil(remaining / MINUTE_MS))}m`;
  }
  if (remaining < 2 * DAY_MS) return `${Math.ceil(remaining / HOUR_MS)}h`;
  return `${Math.floor(remaining / DAY_MS)}d`;
}

const MORNING_HOUR = 9;

/**
 * 09:00 on the next calendar day. Calendar arithmetic, not a fixed 24-hour
 * offset: a spring-forward day is 23 hours long, so the offset would land on
 * the wrong local day across a daylight-saving change.
 */
export function snoozeUntilTomorrow(now: Date): number {
  const next = new Date(now);
  next.setDate(next.getDate() + 1);
  next.setHours(MORNING_HOUR, 0, 0, 0);
  return next.getTime();
}

/**
 * A wake time as the snooze toast says it: "tomorrow, 9:00 AM" for the next
 * calendar day, otherwise "Thu 9:00 AM". `locales` defaults to the user's;
 * tests pin it.
 */
export function formatWakeTime(until: number, now: Date, locales?: string): string {
  const wake = new Date(until);
  const time = new Intl.DateTimeFormat(locales, { hour: "numeric", minute: "2-digit" }).format(
    wake,
  );
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (wake.toDateString() === tomorrow.toDateString()) return `tomorrow, ${time}`;
  return `${new Intl.DateTimeFormat(locales, { weekday: "short" }).format(wake)} ${time}`;
}

/**
 * `setTimeout` delays are signed 32-bit: a far-future wake overflows and fires
 * immediately, which turns one snooze into a tight re-arm loop. Clamped, the
 * timer simply re-arms every ~24.8 days until the wake is in range.
 */
export const MAX_TIMEOUT_MS = 2_147_483_647;

export function nextWakeDelayMs(snoozedUntilValues: readonly number[], now: number): number | null {
  const upcoming = snoozedUntilValues.filter((value) => value > now);
  if (upcoming.length === 0) return null;
  const soonest = Math.min(...upcoming);
  return Math.min(Math.max(0, soonest - now) + 50, MAX_TIMEOUT_MS);
}

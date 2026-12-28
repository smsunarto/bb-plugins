/**
 * Threads that stay open: never settled, never snoozed.
 *
 * bb has no "long-lived" flag on a thread, so a root thread's origin plugin
 * decides. A Captain coordinates crew for days; settling or snoozing it would
 * hide the thread its crew report to. Waking one stays allowed, so a thread
 * snoozed before this rule can still come back; an archived one is off the
 * Settled shelf (`isOwnWork`) and comes back from bb's archive.
 *
 * Only root threads (`parentThreadId == null`) with a long-lived origin stay
 * open. Crew threads spawned by Captain also carry `originPluginId: "captain"`
 * with a `parentThreadId`, so they nest under their Captain and keep Settle
 * and Snooze. A Captain itself is always a root (`bb captain new` starts it
 * top-level and nothing nests it), so no settle or snooze of another thread's
 * family reaches one.
 */

/** Origin plugins whose root threads stay open. */
export const LONG_LIVED_ORIGIN_PLUGIN_IDS: ReadonlySet<string> = new Set(["captain"]);

/** Why Settle and Snooze are unavailable on a long-lived thread. */
export const LONG_LIVED_REASON = "Captain threads stay open";

/** Whether a long-lived thread's plugin started this one: the Captain itself, or its crew. */
export function hasLongLivedOrigin(thread: { originPluginId?: string | null }): boolean {
  return thread.originPluginId != null && LONG_LIVED_ORIGIN_PLUGIN_IDS.has(thread.originPluginId);
}

export function isLongLivedThread(thread: {
  originPluginId?: string | null;
  parentThreadId: string | null;
}): boolean {
  return hasLongLivedOrigin(thread) && thread.parentThreadId === null;
}

/** `LONG_LIVED_REASON` for a long-lived thread, else null. */
export function stayOpenReason(thread: {
  originPluginId?: string | null;
  parentThreadId: string | null;
}): string | null {
  return isLongLivedThread(thread) ? LONG_LIVED_REASON : null;
}

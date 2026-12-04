import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Refusal } from "./output.ts";
import type { MigrationRow, Store } from "./store.ts";

/*
 * The write fence around `bb captain migrate` (BBP-292). One predicate, read
 * from the claim row, decides it for every path:
 *
 * - The old Captain is *moving* while its claim is `running` in a live run of
 *   this server, or `committed`. Turns to it are refused, turns to its crew
 *   wait, and Captain refuses its Drive, routine and repo writes.
 * - The new Captain is *arriving* from its spawn until the hand-off step a
 *   write depends on is done. Turns to it wait until its first message.
 *
 * A `running` claim whose run stopped fences nothing: the old Captain stays
 * usable, and the next migrate run rolls it back.
 */

type FenceStore = Pick<Store, "migration" | "migrationTo" | "anyOpenMigration">;

const shared = globalThis as typeof globalThis & {
  captainMigrationRuns?: Set<string>;
  captainWriteLocks?: Map<string, Promise<unknown>>;
};

/** Live migrate runs in this server process, by claim token; shared across plugin reloads. */
export const RUNNING = (shared.captainMigrationRuns ??= new Set<string>());
const LOCKS = (shared.captainWriteLocks ??= new Map<string, Promise<unknown>>());

/** The hand-off steps, in order. */
export const HAND_OFF_STEPS = [
  "registry",
  "drive",
  "setup",
  "crew",
  "first-message",
  "routines-on",
  "old-routines",
  "archive-old",
] as const;
export type HandOffStep = (typeof HAND_OFF_STEPS)[number];

/** The claim moving this Captain out, while it fences writes. */
export function movingClaim(store: FenceStore, captainId: string): MigrationRow | null {
  const claim = store.migration(captainId);
  if (claim === null) return null;
  if (claim.state === "committed") return claim;
  return claim.state === "running" && RUNNING.has(claim.token) ? claim : null;
}

/** The claim making this Captain, until hand-off step `until` is done. */
export function arrivingClaim(
  store: FenceStore,
  threadId: string,
  until: HandOffStep,
): MigrationRow | null {
  const claim = store.migrationTo(threadId);
  if (claim === null || claim.state === "done") return null;
  return claim.stepsDone.includes(until) ? null : claim;
}

/**
 * Refuse a write to a Captain that is moving, or to a new Captain before the
 * hand-off step the write depends on. `what` names the write.
 */
export function refuseWhileMigrating(
  store: FenceStore,
  captainId: string,
  what: string,
  until: HandOffStep,
): void {
  const moving = movingClaim(store, captainId);
  if (moving !== null) {
    throw new Refusal([
      {
        reason: `${what} is paused: this Captain is moving to its own project`,
        fix:
          moving.state === "committed"
            ? `it moved to ${moving.newId ?? "a new thread"}; rerun bb captain migrate --captain ${moving.oldId} if its hand-off stopped, then retry there`
            : "retry once bb captain migrate finishes",
      },
    ]);
  }
  const arriving = arrivingClaim(store, captainId, until);
  if (arriving !== null) {
    throw new Refusal([
      {
        reason: `${what} is paused: this Captain is still being moved in`,
        fix: `rerun bb captain migrate --captain ${arriving.oldId} if it stopped, then retry`,
      },
    ]);
  }
}

/**
 * Run `work` alone for this Captain: repo writes read the repo list, wait on
 * bb, then write it, so two at once would each act on a list the other changed.
 */
export async function withCaptainLock<T>(captainId: string, work: () => Promise<T>): Promise<T> {
  const before = LOCKS.get(captainId) ?? Promise.resolve();
  const run = before.then(work, work);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  LOCKS.set(captainId, tail);
  try {
    return await run;
  } finally {
    if (LOCKS.get(captainId) === tail) LOCKS.delete(captainId);
  }
}

/** The text of a queued row, as the dispatch hook compares it. */
export const rowText = (row: { content?: readonly unknown[] }): string =>
  (row.content ?? [])
    .map((part) =>
      typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text"
        ? String((part as { text?: unknown }).text ?? "")
        : "",
    )
    .join("");

/** Migrate's own first message to a new Captain: the text it recorded, from this plugin. */
export function firstMessageText(claim: MigrationRow): string | null {
  if (claim.firstMessage === null) return null;
  const text = (JSON.parse(claim.firstMessage) as { text?: unknown }).text;
  return typeof text === "string" ? text : null;
}

/** The parts of bb's `message.dispatch` context the fence reads. */
export type DispatchContext = {
  thread: { id: string; parentThreadId?: string | null };
  parentThreadId?: string | null;
  input: { text: string };
  originPluginId: string | null;
  queuedMessages: readonly {
    originPluginId?: string | null;
    content?: readonly unknown[];
  }[];
};

export type DispatchDecision =
  | { action: "proceed" }
  | { action: "wait"; reason: string; sendAt: number }
  | { action: "reject"; message: string };

const PROCEED: DispatchDecision = { action: "proceed" };
/** A held turn is asked again this often, so a missed release heals itself. */
export const FENCE_RECHECK_MS = 60_000;

/** The fence's answer for one dispatch; synchronous and read-only. */
export function dispatchDecision(
  store: FenceStore,
  pluginId: string,
  context: DispatchContext,
  now: number,
): DispatchDecision {
  if (!store.anyOpenMigration()) return PROCEED;
  const threadId = context.thread.id;
  const moving = movingClaim(store, threadId);
  if (moving !== null) {
    return {
      action: "reject",
      message:
        moving.state === "committed" && moving.newId !== null
          ? `This Captain moved to its own project as ${moving.newId}; send this there.`
          : "This Captain is moving to its own project (bb captain migrate); send this again once it finishes.",
    };
  }
  const parent = context.parentThreadId ?? context.thread.parentThreadId ?? null;
  const parentMoving = parent === null ? null : movingClaim(store, parent);
  if (parentMoving !== null && !parentMoving.stepsDone.includes("crew")) {
    return {
      action: "wait",
      reason: "its Captain is moving to its own project; this waits until the move finishes",
      sendAt: now + FENCE_RECHECK_MS,
    };
  }
  const arriving = arrivingClaim(store, threadId, "first-message");
  if (arriving !== null && !carriesFirstMessage(pluginId, context, arriving)) {
    return {
      action: "wait",
      reason: "this Captain is still being moved in; this waits for its first turn",
      sendAt: now + FENCE_RECHECK_MS,
    };
  }
  return PROCEED;
}

function carriesFirstMessage(
  pluginId: string,
  context: DispatchContext,
  claim: MigrationRow,
): boolean {
  if (claim.state !== "committed") return false;
  const text = firstMessageText(claim);
  if (text === null) return false;
  if (context.queuedMessages.length === 0) {
    return context.originPluginId === pluginId && context.input.text === text;
  }
  return context.queuedMessages.some(
    (row) => row.originPluginId === pluginId && rowText(row) === text,
  );
}

type Hooks = {
  on(hook: "message.dispatch", handler: (context: never) => DispatchDecision): void;
  recheck(hook: "message.dispatch"): Promise<void>;
};

const hooksOf = (bb: object): Hooks | null =>
  (bb as { experimental_hooks?: Hooks }).experimental_hooks ?? null;

/** Answer bb's dispatch checkpoint with the fence. A bb without hooks gets no turn fence. */
export function registerMigrationFence(
  bb: Pick<BbPluginApi, "pluginId" | "log">,
  store: FenceStore,
  now: () => number,
): void {
  const hooks = hooksOf(bb);
  if (hooks === null) return;
  hooks.on("message.dispatch", (context: DispatchContext) => {
    try {
      return dispatchDecision(store, bb.pluginId, context, now());
    } catch (error) {
      // The fence must never stop bb's turns: an error lets this one through.
      bb.log.warn(`migration fence not checked: ${(error as Error).message}`);
      return PROCEED;
    }
  });
  releaseHeldTurns(bb);
}

/** Ask bb to re-ask its held turns now; called whenever the fence lifts. */
export function releaseHeldTurns(bb: object): void {
  void hooksOf(bb)
    ?.recheck("message.dispatch")
    .catch(() => undefined);
}

import type { IconName } from "../hugeicon";
import { snoozeUntilTomorrow } from "../../lib/lifecycle";

export type ActiveThreadShelf =
  | "pinned"
  | "captains"
  | "blocked"
  | "nextAction"
  | "waiting"
  | "slopcop"
  | "automation";

/** The snooze's name in menus and on the row's button. The toast states the time. */
export const SNOOZE_TOMORROW_LABEL = "Snooze until tomorrow";

/** The shelves whose rows a restore brings back. */
export type ParkedShelf = "snoozed" | "settled" | "archived";

export type RowCommand =
  | { kind: "open"; threadId: string; split: boolean }
  | { kind: "settle"; threadId: string }
  | { kind: "snooze"; threadId: string; until: number }
  | { kind: "restore"; threadId: string; shelf: ParkedShelf }
  | { kind: "toggle-read"; threadId: string }
  | { kind: "toggle-pin"; threadId: string };

export type DispatchRowCommand = (command: RowCommand) => void;

export type RowLifecycleState =
  | {
      kind: "active";
      canPark: boolean;
      /**
       * Why this thread stays open (lib/long-lived), or null. Settle and
       * Snooze then stay listed, disabled with the reason.
       */
      stayOpenReason: string | null;
      /** Why Settle waits for bb's answer to a request already under way, or null. */
      settleWaitReason?: string | null;
      snoozeUntilTomorrow: () => void;
      settle: () => void;
    }
  | { kind: "snoozed"; wakeNow: () => void }
  | {
      kind: "settled" | "archived";
      unsettle: () => void;
      settleWaitReason?: string | null;
    };

export type ThreadActionId = "settle" | "snooze-tomorrow" | "wake-now" | "unsettle";

export interface ThreadAction {
  id: ThreadActionId;
  label: string;
  icon: IconName;
  /** Set when the action is listed but unavailable; says why. */
  disabledReason?: string;
  execute: () => void;
}

/**
 * The GTD lifecycle moves for one row. Both menus lead with them, then list
 * bb's thread actions (split, copy link, pin, read, rename, delete, and every
 * plugin's) from its registry (thread-menu-actions). The card's hover
 * buttons pick single entries out of it.
 */
export type ThreadActionPlan = readonly ThreadAction[];

export function buildThreadActionPlan(lifecycle: RowLifecycleState): ThreadActionPlan {
  switch (lifecycle.kind) {
    case "active": {
      const reason = lifecycle.stayOpenReason;
      if (reason !== null) {
        const noop = () => {};
        return [
          { id: "settle", label: "Settle", icon: "Check", disabledReason: reason, execute: noop },
          {
            id: "snooze-tomorrow",
            label: SNOOZE_TOMORROW_LABEL,
            icon: "Clock",
            disabledReason: reason,
            execute: noop,
          },
        ];
      }
      // Settle is bb's archive, which bb offers on every thread, so it is not
      // gated on `canPark` the way a snooze is.
      const actions: ThreadAction[] = [
        withWait(
          { id: "settle", label: "Settle", icon: "Check", execute: lifecycle.settle },
          lifecycle.settleWaitReason,
        ),
      ];
      if (lifecycle.canPark) {
        actions.push({
          id: "snooze-tomorrow",
          label: SNOOZE_TOMORROW_LABEL,
          icon: "Clock",
          execute: lifecycle.snoozeUntilTomorrow,
        });
      }
      return actions;
    }
    case "snoozed":
      return [
        { id: "wake-now", label: "Wake now", icon: "AlarmClock", execute: lifecycle.wakeNow },
      ];
    case "settled":
    case "archived":
      return [
        withWait(
          {
            id: "unsettle",
            label: lifecycle.kind === "settled" ? "Un-settle" : "Unarchive",
            icon: "ArrowTurnBackward",
            execute: lifecycle.unsettle,
          },
          lifecycle.settleWaitReason,
        ),
      ];
  }
}

function withWait(action: ThreadAction, reason: string | null | undefined): ThreadAction {
  return reason === null || reason === undefined
    ? action
    : { ...action, disabledReason: reason, execute: () => {} };
}

/**
 * The plan for a row on `shelf`. The list's shared menu leads with it, and a
 * row's hover buttons pick Snooze and Settle out of it. A thread that stays
 * open (`stayOpenReason`) draws no hover buttons, so only the menu shows the
 * two moves, disabled with the reason.
 */
export function rowActionPlan(
  shelf: "active" | ParkedShelf,
  threadId: string,
  canPark: boolean,
  command: DispatchRowCommand,
  stayOpenReason: string | null = null,
  settleWaitReason: string | null = null,
): ThreadActionPlan {
  if (shelf === "active") {
    return buildThreadActionPlan({
      kind: "active",
      canPark,
      stayOpenReason,
      settleWaitReason,
      snoozeUntilTomorrow: () =>
        command({ kind: "snooze", threadId, until: snoozeUntilTomorrow(new Date()) }),
      settle: () => command({ kind: "settle", threadId }),
    });
  }
  const restore = () => command({ kind: "restore", threadId, shelf });
  return buildThreadActionPlan(
    shelf === "snoozed"
      ? { kind: "snoozed", wakeNow: restore }
      : { kind: shelf, unsettle: restore, settleWaitReason },
  );
}

export function findThreadAction(
  plan: ThreadActionPlan,
  actionId: ThreadActionId,
): ThreadAction | undefined {
  return plan.find(({ id }) => id === actionId);
}

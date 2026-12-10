import type { PluginThreadActionTarget } from "@get-bb/plugin-sdk/app";

/**
 * bb's own Archive. Settle stands in for it on every row, so the row menus
 * leave it out and the settle dispatcher runs it, confirmation included.
 */
export const ARCHIVE_ACTION_KEY = "bb--core/archive";

/** bb's own Pin / Unpin thread action key in the shared row-action registry. */
export const PIN_ACTION_KEY = "bb--core/pin";

/** bb's own Mark read / Mark unread thread action key in the shared registry. */
export const READ_ACTION_KEY = "bb--core/read";

/**
 * Actions the touch sheet leaves out, so a long press offers only the moves
 * that matter on a phone. The desktop right-click menu keeps them all.
 */
export const SHEET_HIDDEN_ACTION_KEYS: ReadonlySet<string> = new Set([
  "bb--core/copyLink",
  "bb--core/newThreadInEnvironment",
  "bb--core/read",
  "bb--core/rename",
  "bb--core/regenerateTitle",
  "push-notifications/notifications",
]);

/** The thread a bb thread action runs on: bb resolves the rest from the id, as its menus do. */
export type ThreadActionTarget = Pick<PluginThreadActionTarget, "id">;

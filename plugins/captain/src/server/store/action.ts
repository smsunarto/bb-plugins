import {
  browserSessionRefSchema,
  checkLinkLabel,
  checkLinkUrl,
  type BrowserSessionRef,
  type ItemLink,
} from "../../contract/link.ts";
import { ensureColumns, type Database } from "./migrations.ts";

/**
 * The direct action an access ask or a blocker note stores: a link
 * (`link_url`, normalized; `link_label`; `link_bb_browser` 1 to open it in
 * bb's Browser) and a browser-automation session (`browser_session`, JSON
 * `BrowserSessionRef`). All null on a row without one.
 */
export type Action = { link: ItemLink | null; browser: BrowserSessionRef | null };
export const NO_ACTION: Action = { link: null, browser: null };

/** The action columns, in `actionColumns` order. */
const ACTION_COLUMNS = [
  "link_url TEXT",
  "link_label TEXT",
  "link_bb_browser INTEGER",
  "browser_session TEXT",
] as const;

export function addActionColumns(db: Database, table: "asks" | "notes"): void {
  ensureColumns(db, table, ACTION_COLUMNS);
}

export type ActionRecord = {
  link_url: string | null;
  link_label: string | null;
  link_bb_browser: number | null;
  browser_session: string | null;
};

/** A stored row's action. Only what the CLI would accept is served; anything else reads as none. */
export function actionOf(row: ActionRecord): Action {
  const url = row.link_url === null ? null : checkLinkUrl(row.link_url);
  const label = row.link_label === null ? null : checkLinkLabel(row.link_label);
  const link =
    url?.ok && label?.ok
      ? { url: url.url, label: label.label, bbBrowser: row.link_bb_browser === 1 }
      : null;
  let browser: BrowserSessionRef | null = null;
  if (row.browser_session !== null) {
    try {
      const parsed = browserSessionRefSchema.safeParse(JSON.parse(row.browser_session));
      if (parsed.success) browser = parsed.data;
    } catch {
      // An unreadable row shows no session rather than failing the banner.
    }
  }
  return { link, browser };
}

/** The values for the action columns, in `link_url, link_label, link_bb_browser, browser_session` order. */
export function actionColumns(
  action: Action,
): [string | null, string | null, number | null, string | null] {
  const { link, browser } = action;
  return [
    link?.url ?? null,
    link?.label ?? null,
    link === null ? null : Number(link.bbBrowser),
    browser === null ? null : JSON.stringify(browser),
  ];
}

/**
 * The action a rerun leaves: each half it names replaces the stored one, and
 * each half it leaves out is kept. A sign-in URL or a session expires, so the
 * newest wins, and a rerun with only a new session keeps the link.
 */
export function mergeAction(stored: Action, draft: Partial<Action>): Action {
  return { link: draft.link ?? stored.link, browser: draft.browser ?? stored.browser };
}

export function sameAction(a: Action, b: Action): boolean {
  return JSON.stringify([a.link, a.browser]) === JSON.stringify([b.link, b.browser]);
}

/** The item fields an action adds: each half only when set, so items without one are unchanged. */
export function actionFields(action: Action): Partial<Action> {
  return {
    ...(action.link === null ? {} : { link: action.link }),
    ...(action.browser === null ? {} : { browser: action.browser }),
  };
}

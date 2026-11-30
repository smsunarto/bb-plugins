import {
  checkLinkLabel,
  checkLinkUrl,
  type BrowserSessionRef,
  type ItemLink,
} from "../../contract/link.ts";
import type { Database } from "./migrations.ts";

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

/**
 * Add the action columns a table lacks, each once (BBP-210). Outside the
 * numbered migrations, so their history stays as every installed Captain ran
 * it. Does nothing when the table does not exist yet.
 */
export function addActionColumns(db: Database, table: "asks" | "notes"): void {
  const columns = new Set(
    db
      .prepare<[], { name: string }>(`PRAGMA table_info(${table})`)
      .all()
      .map(({ name }) => name),
  );
  if (columns.size === 0) return;
  for (const column of ACTION_COLUMNS) {
    if (!columns.has(column.split(" ")[0] as string)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
    }
  }
}

export type ActionRecord = {
  link_url: string | null;
  link_label: string | null;
  link_bb_browser: number | null;
  browser_session: string | null;
};

/** A stored row's action. Only what the CLI would accept is served; anything else reads as none. */
export function actionOf(row: ActionRecord): Action {
  return { link: linkOf(row), browser: browserOf(row.browser_session) };
}

function linkOf(row: ActionRecord): ItemLink | null {
  if (row.link_url === null || row.link_label === null) return null;
  const url = checkLinkUrl(row.link_url);
  const label = checkLinkLabel(row.link_label);
  if (!url.ok || !label.ok) return null;
  return { url: url.url, label: label.label, bbBrowser: row.link_bb_browser === 1 };
}

function browserOf(json: string | null): BrowserSessionRef | null {
  if (json === null) return null;
  try {
    const value = JSON.parse(json) as Partial<BrowserSessionRef>;
    if (
      typeof value.sessionId === "string" &&
      typeof value.threadId === "string" &&
      typeof value.hostId === "string" &&
      (value.backend === "desktop" || value.backend === "local")
    ) {
      const { sessionId, threadId, hostId, backend } = value;
      return { sessionId, threadId, hostId, backend };
    }
  } catch {
    // An unreadable row shows no session rather than failing the banner.
  }
  return null;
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

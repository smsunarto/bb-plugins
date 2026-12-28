/**
 * What a Change asks of the reader now: the review queue's groups. It reads
 * the chips the server already derived, so the queue, the nav and the cards
 * name one state the same way; only who has to act is decided here.
 */
import type { NavRow } from "./review.ts";

/**
 * In the queue's order: someone waits on the reader, then what one click
 * finishes, then what needs work, a person's request before a machine's.
 */
export const NEEDS = ["review", "merge", "changes", "conflicts", "checks"] as const;
export type Need = (typeof NEEDS)[number];

/**
 * The one thing the row needs from the reader, or null when it waits on
 * someone else, on a machine, or on the reader's own next commit. A review
 * asked of the reader comes before the pull request's own problems, which are
 * its author's. Otherwise only the reader's own Changes need anything, in the
 * order `statusLine` words them. A ready pull request counts even when its base
 * is another open one's branch: that may be a stack or a long-lived branch, and
 * a row too many costs less than a hidden one.
 */
export function needOf(row: NavRow): Need | null {
  if (row.asked && row.state === "open") return "review";
  if (!row.mine) return null;
  const has = (id: string) => row.chips.some((chip) => chip.id === id);
  if (has("conflicted") || has("conflicts")) return "conflicts";
  if (has("failed")) return "checks";
  if (has("changes")) return "changes";
  return has("ready") ? "merge" : null;
}

const newestFirst = (a: NavRow, b: NavRow) =>
  (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.key.localeCompare(b.key);

export type Attention = {
  /** Only the needs some row has, in `NEEDS` order, newest first inside each. */
  needs: { need: Need; rows: NavRow[] }[];
  /** Everything that asks nothing of the reader, newest first. */
  rest: NavRow[];
};

export function attention(rows: readonly NavRow[]): Attention {
  const by = new Map<Need | null, NavRow[]>();
  for (const row of rows.toSorted(newestFirst)) {
    const need = needOf(row);
    by.set(need, [...(by.get(need) ?? []), row]);
  }
  return {
    needs: NEEDS.flatMap((need) => {
      const found = by.get(need);
      return found ? [{ need, rows: found }] : [];
    }),
    rest: by.get(null) ?? [],
  };
}

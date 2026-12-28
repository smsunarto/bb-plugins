/**
 * What a Change asks of the reader now: the review queue's groups. It reads
 * the chips the server already derived, so the queue, the nav and the cards
 * name one state the same way; only who has to act is decided here.
 */
import type { ChangeRow, NavRow } from "./review.ts";

/**
 * In the queue's order: someone waits on the reader, then what one click
 * finishes, then what needs work, a person's request before a machine's.
 */
export const NEEDS = ["review", "merge", "changes", "conflicts", "checks"] as const;
export type Need = (typeof NEEDS)[number];

/** A branch as a pull request names its base, whatever remote the source read it from. */
const baseId = (repo: string, branch: string) => `${repo}\n${branch.replace(/^origin\//, "")}`;

/** The unmerged branches the sources list: a pull request into one of them waits for it. */
export function unmergedBranches(sources: readonly (readonly ChangeRow[])[]): ReadonlySet<string> {
  const branches = new Set<string>();
  for (const rows of sources)
    for (const row of rows)
      if (row.state !== "merged" && row.state !== "closed")
        branches.add(baseId(row.repo, row.branch));
  return branches;
}

/**
 * The one thing the row needs from the reader, or null when it waits on
 * someone else, on a machine, or on the reader's own next commit. A review
 * asked of the reader comes before the pull request's own problems, which are
 * its author's. Otherwise only the reader's own Changes need anything, in the
 * order `statusLine` words them.
 */
export function needOf(row: NavRow, unmerged: ReadonlySet<string>): Need | null {
  if (row.asked && row.state === "open") return "review";
  if (!row.mine) return null;
  const has = (id: string) => row.chips.some((chip) => chip.id === id);
  if (has("conflicted") || has("conflicts")) return "conflicts";
  if (has("failed")) return "checks";
  if (has("changes")) return "changes";
  // Merging into a branch that has not landed is not the next step: the one below it is.
  const stacked = row.baseRef !== null && unmerged.has(baseId(row.repo, row.baseRef));
  return has("ready") && !stacked ? "merge" : null;
}

const newestFirst = (a: NavRow, b: NavRow) =>
  (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.key.localeCompare(b.key);

export type Attention = {
  /** Only the needs some row has, in `NEEDS` order, newest first inside each. */
  needs: { need: Need; rows: NavRow[] }[];
  /** Everything that asks nothing of the reader, newest first. */
  rest: NavRow[];
};

export function attention(rows: readonly NavRow[], unmerged: ReadonlySet<string>): Attention {
  const by = new Map<Need | null, NavRow[]>();
  for (const row of rows.toSorted(newestFirst)) {
    const need = needOf(row, unmerged);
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

// How undo puts one document back, shared by the server (src/server/undo.ts) and the page's optimistic copy
// (src/shared/sync.ts), so both reach the same result.
//
// An undo entry holds a document as the action found it (`before`) and as the action left it (`after`); null means the
// document didn't exist. Undo reverses only the fields the action changed, and only where the document still holds
// what the action wrote: a field edited since (in this window or another) keeps the newer value and is reported as
// skipped. yoji's Convex undo put whole documents back, which erased later edits to other fields.

/** Bookkeeping every write changes. Undo neither compares nor restores it; a restore stamps it afresh. */
const BOOKKEEPING = new Set(["updatedAt"]);

type Fields = Record<string, unknown>;

export interface DocRestore<T> {
  /** The document after undo: null deletes it; `unchanged` leaves it as it is. */
  next: T | null | "unchanged";
  /** Fields left alone because they changed after the action; "*" when the whole document was. */
  skipped: string[];
}

/** Deep equality of JSON values; a missing key equals undefined. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bs = b as unknown[];
    return a.length === bs.length && a.every((x, i) => sameValue(x, bs[i]));
  }
  const ao = a as Fields,
    bo = b as Fields;
  for (const k of new Set([...Object.keys(ao), ...Object.keys(bo)]))
    if (!sameValue(ao[k], bo[k])) return false;
  return true;
}

const sameDoc = (a: Fields, b: Fields): boolean => {
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)]))
    if (!BOOKKEEPING.has(k) && !sameValue(a[k], b[k])) return false;
  return true;
};

/**
 * What undoing one action does to one document. `cur` is the document now, without its id and creation time.
 * `now` stamps `updatedAt` on a document that gets fields back.
 */
export function restoreDoc<T extends object>(
  cur: T | null,
  before: T | null,
  after: T | null,
  now: number,
): DocRestore<T> {
  // The action created it: remove it, unless it was edited since.
  if (!before) {
    if (!cur) return { next: "unchanged", skipped: [] };
    if (after && sameDoc(cur as Fields, after as Fields)) return { next: null, skipped: [] };
    return { next: "unchanged", skipped: ["*"] };
  }
  // The action deleted it: bring it back as it was.
  if (!after) return cur ? { next: "unchanged", skipped: ["*"] } : { next: before, skipped: [] };
  // Deleted since: leave it gone.
  if (!cur) return { next: "unchanged", skipped: ["*"] };
  const next: Fields = { ...(cur as Fields) },
    b = before as Fields,
    a = after as Fields,
    skipped: string[] = [];
  let restored = false;
  for (const k of new Set([...Object.keys(b), ...Object.keys(a)])) {
    if (BOOKKEEPING.has(k) || sameValue(b[k], a[k])) continue;
    if (!sameValue(next[k], a[k])) {
      skipped.push(k);
      continue;
    }
    if (b[k] === undefined) delete next[k];
    else next[k] = b[k];
    restored = true;
  }
  if (!restored) return { next: "unchanged", skipped };
  if ("updatedAt" in next || "updatedAt" in b) next.updatedAt = now;
  return { next: next as T, skipped };
}

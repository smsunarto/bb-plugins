import type { Change, State } from "./model";

export const legacy = "inbox.moves.v1";
const prefix = "inbox.item.v2:";
export const storageKey = "inbox.moves.v3";
type Store = Pick<Storage, "length" | "key" | "getItem" | "setItem">;
export type Undo = Array<{ key: string; before?: Change; after: Change }>;

export function readMoves(store: Store): State {
  const raw = store.getItem(storageKey);
  if (raw !== null) return JSON.parse(raw);
  // Only scan legacy entries on migration. Keep the old data available for rollback.
  const moves: State = JSON.parse(store.getItem(legacy) ?? "{}");
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i);
    if (key?.startsWith(prefix)) {
      const value = store.getItem(key);
      if (value) moves[key.slice(prefix.length)] = JSON.parse(value);
    }
  }
  return moves;
}

export function undoMoves(store: Store, undo: Undo) {
  const moves = readMoves(store);
  for (const { key, before, after } of undo) {
    if (JSON.stringify(moves[key]) !== JSON.stringify(after)) continue;
    if (before) moves[key] = before;
    else delete moves[key];
  }
  store.setItem(storageKey, JSON.stringify(moves));
}

export function writeMoves(store: Store, keys: string[], change: Change): Undo {
  const moves = readMoves(store);
  const undo = keys.map((key) => {
    const before = moves[key];
    const after = { ...before, ...change };
    moves[key] = after;
    return { key, before, after };
  });
  store.setItem(storageKey, JSON.stringify(moves));
  return undo;
}

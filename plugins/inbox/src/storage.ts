import type { Change, State } from "./model";

export const legacy = "inbox.moves.v1";
export const prefix = "inbox.item.v2:";
type Store = Pick<Storage, "length" | "key" | "getItem" | "setItem" | "removeItem">;
export type Undo = Array<{ key: string; before: string | null; after: string }>;

export function readMoves(store: Store): State {
  const moves: State = JSON.parse(store.getItem(legacy) ?? "{}");
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i);
    if (key?.startsWith(prefix)) {
      const raw = store.getItem(key);
      if (raw) moves[key.slice(prefix.length)] = JSON.parse(raw);
    }
  }
  return moves;
}

export function undoMoves(store: Store, undo: Undo) {
  for (const { key, before, after } of undo) {
    if (store.getItem(key) !== after) continue;
    if (before === null) store.removeItem(key);
    else store.setItem(key, before);
  }
}

export function writeMoves(store: Store, keys: string[], change: Change): Undo {
  const previous: State = JSON.parse(store.getItem(legacy) ?? "{}");
  const undo: Undo = [];
  try {
    for (const id of keys) {
      const key = prefix + id;
      const before = store.getItem(key);
      const after = JSON.stringify({ ...(before ? JSON.parse(before) : previous[id]), ...change });
      store.setItem(key, after);
      undo.push({ key, before, after });
    }
    return undo;
  } catch (error) {
    undoMoves(store, undo);
    throw error;
  }
}

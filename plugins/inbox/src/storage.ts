import type { Change, State } from "./model";

export const legacy = "inbox.moves.v1";
export const editPrefix = "inbox:edit:";
const oldPrefix = "inbox.item.v2:";
type Store = Pick<Storage, "length" | "key" | "getItem" | "setItem" | "removeItem">;
export type Undo = Array<{ key: string; before: string | null; after: string }>;

function readEdit(raw: string): Change {
  const edit = JSON.parse(raw) as Change & { moveId?: string };
  delete edit.moveId;
  return edit;
}

// Old formats are read-only fallbacks. A new edit always takes precedence.
function fallback(store: Store) {
  const snapshot = store.getItem("inbox.moves.v3");
  const values: State = JSON.parse(snapshot ?? store.getItem(legacy) ?? "{}");
  return (id: string): Change | undefined => {
    const old = snapshot === null ? store.getItem(oldPrefix + id) : null;
    return old ? JSON.parse(old) : values[id];
  };
}

export function readMoves(store: Store): State {
  const snapshot = store.getItem("inbox.moves.v3");
  const moves: State = JSON.parse(snapshot ?? store.getItem(legacy) ?? "{}");
  const edits: State = {};
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i);
    if (key?.startsWith(editPrefix))
      edits[key.slice(editPrefix.length)] = readEdit(store.getItem(key) ?? "{}");
    else if (!snapshot && key?.startsWith(oldPrefix))
      moves[key.slice(oldPrefix.length)] = JSON.parse(store.getItem(key) ?? "{}");
  }
  return { ...moves, ...edits };
}

// Re-read only the touched keys. A later write can already have overtaken a
// storage event, so the current value wins over the event's old payload.
export function refreshEdits(store: Store, state: State, ids: Iterable<string>): State {
  const next = { ...state };
  for (const id of ids) {
    const raw = store.getItem(editPrefix + id);
    if (raw !== null) next[id] = readEdit(raw);
    else delete next[id];
  }
  return next;
}

export function undoMoves(store: Store, undo: Undo) {
  for (const { key, before, after } of undo) {
    const name = editPrefix + key;
    if (store.getItem(name) !== after) continue;
    if (before === null) store.removeItem(name);
    else store.setItem(name, before);
  }
}

export function writeMoves(store: Store, keys: string[], change: Change): Undo {
  // The raw value doubles as Undo's ownership token. Two tabs can make
  // identical moves, so tag each write even when its display value repeats.
  const moveId = crypto.getRandomValues(new Uint32Array(4)).join(".");
  const undo: Undo = [];
  let previous: ReturnType<typeof fallback> | undefined;
  try {
    for (const key of new Set(keys)) {
      const name = editPrefix + key;
      const before = store.getItem(name);
      const base = before ? JSON.parse(before) : (previous ??= fallback(store))(key);
      const after = JSON.stringify({ ...base, ...change, moveId });
      store.setItem(name, after);
      undo.push({ key, before: before ?? (base ? JSON.stringify(base) : null), after });
    }
    return undo;
  } catch (error) {
    undoMoves(store, undo);
    throw error;
  }
}

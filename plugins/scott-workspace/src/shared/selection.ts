// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/selection.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// Multi-select on the Tasks list: which rows are picked, the anchor a ⇧-click or ⇧↑/↓ extends from,
// and row keys for subtasks. Pure, so desktop tests can drive it without a DOM.

/**
 * A picked row: a task id, or "<task id>:<subtask id>" for a subtask row, so a pick stays on its subtask when another
 * window adds, removes or moves subtasks. Neither id ever contains ":".
 */
export type RowKey = string;

export interface Picks {
  picked: RowKey[];
  /** The row the last plain toggle landed on; ⇧-click and ⇧↑/↓ extend from it. */
  anchor: RowKey | null;
}

export const NO_PICKS: Picks = { picked: [], anchor: null };

/** A subtask row's key: by its id, or by its place for one without an id yet (it can't be picked for a write). */
export const subKey = (taskId: string, subId: string | undefined, index?: number): RowKey =>
  `${taskId}:${subId ?? `#${index ?? ""}`}`;

/** The task a row key belongs to, and the subtask's id when it is a subtask row. */
export function parseKey(key: RowKey): { task: string; sub?: string } {
  const at = key.lastIndexOf(":");
  if (at < 0) return { task: key };
  return { task: key.slice(0, at), sub: key.slice(at + 1) };
}

export const isTaskKey = (key: RowKey): boolean => !key.includes(":");

/** ⌘-click, a checkbox click or X: flips one row and makes it the anchor. */
export function toggleRow(s: Picks, key: RowKey): Picks {
  const picked = s.picked.includes(key) ? s.picked.filter((k) => k !== key) : [...s.picked, key];
  return { picked, anchor: key };
}

/**
 * ⇧-click: picks every row from the anchor (or `from`, the focused row, when nothing was toggled yet) to `key`,
 * in the order shown, keeping rows picked earlier. The anchor stays put, so a second ⇧-click re-aims the range.
 */
export function rangeTo(
  s: Picks,
  rows: readonly RowKey[],
  key: RowKey,
  from: RowKey | null = null,
): Picks {
  const start =
    s.anchor && rows.includes(s.anchor) ? s.anchor : from && rows.includes(from) ? from : null;
  const b = rows.indexOf(key);
  if (b < 0) return s;
  if (start === null) return toggleRow(s, key);
  const a = rows.indexOf(start);
  const span = rows.slice(Math.min(a, b), Math.max(a, b) + 1);
  return { picked: [...s.picked, ...span.filter((k) => !s.picked.includes(k))], anchor: start };
}

/** ⌘A: every row shown, anchored on the first. */
export function selectAll(rows: readonly RowKey[]): Picks {
  return { picked: [...rows], anchor: rows[0] ?? null };
}

/**
 * ⇧↓ / ⇧↑ from the focused row: picks it and the next row, or, when the step goes back over a row that is
 * already picked, unpicks the row being left. Returns the new focus, so repeated presses grow or shrink the run.
 */
export function extend(
  s: Picks,
  rows: readonly RowKey[],
  focus: RowKey | null,
  dir: 1 | -1,
): { picks: Picks; focus: RowKey | null } {
  if (!rows.length) return { picks: s, focus };
  const i = focus ? rows.indexOf(focus) : -1;
  if (i < 0) {
    const first = dir > 0 ? rows[0] : rows[rows.length - 1];
    return {
      picks: { picked: s.picked.includes(first) ? s.picked : [...s.picked, first], anchor: first },
      focus: first,
    };
  }
  const next = rows[i + dir];
  const cur = rows[i];
  if (next === undefined)
    return {
      picks: s.picked.includes(cur) ? s : { picked: [...s.picked, cur], anchor: s.anchor ?? cur },
      focus: cur,
    };
  if (s.picked.includes(cur) && s.picked.includes(next) && cur !== s.anchor)
    return { picks: { ...s, picked: s.picked.filter((k) => k !== cur) }, focus: next };
  const add = [cur, next].filter((k) => !s.picked.includes(k));
  return { picks: { picked: [...s.picked, ...add], anchor: s.anchor ?? cur }, focus: next };
}

/** Drops picks whose task or subtask no longer exists (deleted here or on another device). */
export function prunePicks(s: Picks, exists: (key: RowKey) => boolean): Picks {
  const picked = s.picked.filter(exists);
  if (picked.length === s.picked.length) return s;
  return { picked, anchor: s.anchor && exists(s.anchor) ? s.anchor : null };
}

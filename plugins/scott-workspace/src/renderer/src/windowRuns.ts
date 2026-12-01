// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/windowRuns.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
// Windowing for long lists: which rows to draw near the viewport, with spacers standing in for the rest.

/** Where each row starts in its list, from its height; the last entry is the list's whole height. */
export function offsetsOf(heights: readonly number[]): number[] {
  const out = [0];
  for (const h of heights) out.push(out[out.length - 1]! + h);
  return out;
}

/** The first row that ends after `y`, or the row count when none does. */
function rowAt(offsets: readonly number[], y: number): number {
  let lo = 0,
    hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid + 1]! > y) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

export interface Run {
  start: number;
  end: number;
  /** The space before the run's first row that rows left undrawn fill. */
  gap: number;
}

/**
 * The runs of rows to draw: those overlapping [from, to) in the list's own coordinates, plus the pinned ones (the
 * selected or edited row, the one being dragged), each run with the gap before it. The gap after the last run is
 * `offsets.at(-1) - offsets[last.end]`.
 */
export function windowRuns(
  offsets: readonly number[],
  from: number,
  to: number,
  pins: Iterable<number> = [],
): Run[] {
  const n = offsets.length - 1,
    show = new Set<number>();
  if (to > from) for (let i = rowAt(offsets, from); i < n && offsets[i]! < to; i++) show.add(i);
  for (const i of pins) if (i >= 0 && i < n) show.add(i);
  const runs: Run[] = [];
  let at = 0;
  for (const i of [...show].sort((a, b) => a - b)) {
    const last = runs[runs.length - 1];
    if (last && last.end === i) last.end = i + 1;
    else runs.push({ start: i, end: i + 1, gap: offsets[i]! - offsets[at]! });
    at = i + 1;
  }
  return runs;
}

/** The space after the drawn runs, down to the list's end. */
export const tailGap = (offsets: readonly number[], runs: readonly Run[]): number =>
  offsets[offsets.length - 1]! - offsets[runs.length ? runs[runs.length - 1]!.end : 0]!;

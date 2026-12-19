/**
 * Pure contiguous range selection for desktop drag-to-settle / drag-to-wake /
 * drag-to-unsettle.
 */

export type DragBatchActionKind = "settle" | "unsettle" | "wake";

/**
 * Returns the contiguous slice between `anchorId` and `currentId` (inclusive)
 * in `orderedIds`, filtered to rows eligible for the action. Preserves
 * `orderedIds` display order so batch execution is deterministic.
 */
export function computeContiguousSelection(
  orderedIds: readonly string[],
  anchorId: string,
  currentId: string,
  eligible: ReadonlySet<string>,
): string[] {
  const anchorIdx = orderedIds.indexOf(anchorId);
  if (anchorIdx === -1) return eligible.has(anchorId) ? [anchorId] : [];
  const currentIdx = orderedIds.indexOf(currentId);
  if (currentIdx === -1) return eligible.has(anchorId) ? [anchorId] : [];
  const start = Math.min(anchorIdx, currentIdx);
  const end = Math.max(anchorIdx, currentIdx);
  const result: string[] = [];
  for (let i = start; i <= end; i++) {
    const id = orderedIds[i]!;
    if (eligible.has(id)) result.push(id);
  }
  return result;
}

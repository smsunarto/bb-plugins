/** The first `limit` rows across `groups`, each group with the rows of it that are left; a group with none is dropped. */
export function takeRows<Group, Row>(
  groups: readonly Group[],
  rowsOf: (group: Group) => readonly Row[],
  limit: number,
): { readonly group: Group; readonly rows: readonly Row[] }[] {
  let left = limit;
  const taken: { group: Group; rows: readonly Row[] }[] = [];
  for (const group of groups) {
    const rows = rowsOf(group).slice(0, Math.max(0, left));
    if (rows.length === 0) continue;
    left -= rows.length;
    taken.push({ group, rows });
  }
  return taken;
}

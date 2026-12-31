/**
 * bb's items with the ones in `ids` put in that order. They trade places only
 * with each other, so every other item, such as one kept in More, stays put.
 */
export function placeInOrder<Item extends { id: string }>(
  items: readonly Item[],
  ids: readonly string[],
): Item[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const moved = ids.flatMap((id) => byId.get(id) ?? []);
  const places = new Set(moved);
  return items.map((item) => (places.has(item) ? moved.shift()! : item));
}

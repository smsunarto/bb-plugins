import { useCallback, useMemo, useState } from "react";
import { typeaheadSuggestionKey, type TypeaheadSuggestion } from "./typeahead-suggestions";

/** What one opening of the menu has shown for one query. */
interface Shown {
  view: string;
  /** Group and row keys, in the order they first showed. */
  order: ReadonlySet<string>;
  highlight: string | null;
  /** Whether the highlight goes away with its row: the search has ended once, or the person set it. */
  fixed: boolean;
}

interface RowGroup {
  key: string;
  suggestions: readonly TypeaheadSuggestion[];
}

function inOrder<Group extends RowGroup>(groups: readonly Group[], order: ReadonlySet<string>) {
  const places = new Map([...order].map((key, index) => [key, index]));
  const place = (key: string) => places.get(key) ?? places.size;
  const sorted = groups.map((group) => ({
    ...group,
    suggestions: [...group.suggestions].sort(
      (a, b) => place(typeaheadSuggestionKey(a)) - place(typeaheadSuggestionKey(b)),
    ),
  }));
  return sorted.sort((a, b) => place(a.key) - place(b.key));
}

/**
 * Keeps an open menu still while its search goes on. The highlight stays on its row until the
 * person moves it or types, and a row that leaves takes the highlight with it. Only the highlight
 * the menu itself put on a row left over from the previous query goes to the first row again.
 * With `holdOrder`, rows that arrive late go after the ones on show. `view` names the menu's
 * trigger and query.
 */
export function useHeldRows<Group extends RowGroup>(
  view: string,
  groups: readonly Group[],
  { holdOrder, settled }: { holdOrder: boolean; settled: boolean },
) {
  const [shown, setShown] = useState<Shown>({
    view: "",
    order: new Set(),
    highlight: null,
    fixed: false,
  });
  const now: Shown =
    shown.view === view ? shown : { view, order: new Set(), highlight: null, fixed: false };
  const { order } = now;
  const held = useMemo(
    () => (holdOrder && order.size > 0 ? inOrder(groups, order) : groups),
    [groups, holdOrder, order],
  );
  const rows = useMemo(() => held.flatMap((group) => group.suggestions), [held]);
  const index = rows.findIndex((row) => typeaheadSuggestionKey(row) === now.highlight);

  const late = holdOrder
    ? held
        .flatMap(({ key, suggestions }) => [key, ...suggestions.map(typeaheadSuggestionKey)])
        .filter((key) => !order.has(key))
    : [];
  const highlight =
    index < 0 && rows[0] && (now.highlight === null || !now.fixed)
      ? typeaheadSuggestionKey(rows[0])
      : now.highlight;
  if (now !== shown || late.length > 0 || highlight !== now.highlight || (settled && !now.fixed)) {
    setShown({
      view,
      order: late.length > 0 ? new Set([...order, ...late]) : order,
      highlight,
      fixed: now.fixed || settled,
    });
  }
  const setHighlight = useCallback(
    (key: string) => setShown((current) => ({ ...current, highlight: key, fixed: true })),
    [],
  );
  return { groups: held, rows, index, setHighlight };
}

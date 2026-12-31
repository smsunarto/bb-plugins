import { useLayoutEffect } from "react";
import {
  useSdk,
  type ExperimentalSidebarNavigationActions as Actions,
  type ExperimentalSidebarNavigationItem as Item,
} from "@get-bb/plugin-sdk/app";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import { placeInOrder } from "../lib/rail-order";
import { useCommittedEvent } from "./use-committed-event";

type Draft = readonly string[] | null;

/** Kept outside the rail, so one that mounts while the first move is saving finishes it. */
const drafts = new WeakMap<object, StoreApi<Draft>>();

function draftFor(sdk: object) {
  let store = drafts.get(sdk);
  if (store === undefined) drafts.set(sdk, (store = createStore<Draft>(() => null)));
  return store;
}

/**
 * The rail's order is bb's own navigation order. bb can't say whether the user
 * chose it for the rail, so until the first move the rail keeps its own order
 * (`custom` is false). That move is held in `draft` until `saveCustom` has
 * recorded it, and only then goes to bb, so a failed save changes nothing.
 */
export function useRailOrder({
  items,
  actions,
  custom,
  saveCustom,
}: {
  items: readonly Item[];
  actions: Actions;
  custom: boolean;
  saveCustom: (settled: (ok: boolean) => void) => void;
}) {
  const store = draftFor(useSdk());
  const draft = useStore(store);
  const apply = useCommittedEvent((ids: readonly string[]) =>
    actions.setOrder(placeInOrder(items, ids).map((item) => item.id)),
  );
  // Before paint, so the icons never show in an order between the two.
  useLayoutEffect(() => {
    if (!draft || !custom) return;
    apply(draft);
    store.setState(null, true);
  }, [draft, custom, apply, store]);
  /** Takes the pinned items' ids in their new order. */
  const reorder = useCommittedEvent((ids: readonly string[]) => {
    if (custom) return void apply(ids);
    store.setState(ids, true);
    // A move made while the first one saves goes out with it.
    if (!draft) saveCustom((ok) => ok || store.setState(null, true));
  });
  return { draft, reorder };
}

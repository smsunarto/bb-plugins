import { useEffect, useSyncExternalStore } from "react";
import type { Store, View } from "./store.ts";

export const useView = (store: Store): View =>
  useSyncExternalStore(store.subscribe, store.getView, store.getView);

/** For a surface someone opened: detailed numbers, read often while it is on screen. */
export function useLook(store: Store): View {
  useEffect(() => store.look(), [store]);
  return useView(store);
}

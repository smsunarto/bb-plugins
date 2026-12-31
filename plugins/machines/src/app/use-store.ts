import { useRealtimeConnectionState } from "@get-bb/plugin-sdk/app";
import { useEffect, useSyncExternalStore } from "react";
import type { Store, View } from "./store.ts";

/**
 * The numbers, kept fresh while the surface is on screen and bb is connected. A
 * surface someone opened asks for `detail`: everything, and often.
 */
export function useView(store: Store, detail: boolean): View {
  // A connection that is still opening for the first time has lost nothing.
  const isLost = useRealtimeConnectionState() === "reconnecting";
  useEffect(() => (isLost ? store.age() : store.watch(detail)), [store, detail, isLost]);
  return useSyncExternalStore(store.subscribe, store.getView, store.getView);
}

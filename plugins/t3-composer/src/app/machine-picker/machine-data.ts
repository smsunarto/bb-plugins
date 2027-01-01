import { useEffect, useEffectEvent, useSyncExternalStore } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { shared } from "../window";
import { listen, type MachineData, type PlaceLists } from "./place-store";

/**
 * The machines, environments and project the machine sheet lists. Shows what is cached at
 * once and refreshes all three each time the sheet opens, so a machine that came online since
 * shows up without a reload. Three reads, none per machine. bb checks each environment on each
 * machine in the background and says when an answer changed, which reads the catalog again.
 */
export function useMachineData(projectId: string | undefined, open: boolean): MachineData {
  const sdk = useSdk();
  const { places } = shared;
  useSyncExternalStore(places.subscribe, places.version);
  const load = useEffectEvent((id: string) => {
    places.refreshMachineData(sdk, id);
    return listen(() =>
      sdk.subscribe({
        event: "system:changed",
        callback: ({ changes }) => {
          if (changes.includes("environment-availability-changed"))
            places.refreshProviders(sdk, id);
        },
      }),
    );
  });
  useEffect(() => (open && projectId ? load(projectId) : undefined), [open, projectId]);
  return places.machineData(projectId);
}

/** See `PlaceStore.failed`. */
export function usePlacesFailed(current: boolean): "projects" | "machines" | null {
  const { places } = shared;
  return useSyncExternalStore(places.subscribe, () => places.failed(current));
}

const ignoreChanges = () => () => {};

/** Subscribe without starting another read. The embedded composer holds the lists. */
export function useCurrentPlaces(listens = true): PlaceLists {
  const { places } = shared;
  useSyncExternalStore(listens ? places.subscribe : ignoreChanges, () =>
    listens ? places.version() : 0,
  );
  return places.current();
}

/**
 * Reads the project and machine lists when the composer mounts and keeps them current through
 * BB's project and host events, a reconnect and window focus; `onRefresh` runs with each of
 * those refreshes. Renders nothing again when the lists change: `PlaceStore.current` has them.
 */
export function useHeldPlaces(onRefresh: () => void): void {
  const sdk = useSdk();
  const follow = useEffectEvent(onRefresh);
  const hold = useEffectEvent(() => shared.places.hold(sdk, () => follow()));
  useEffect(() => hold(), []);
}

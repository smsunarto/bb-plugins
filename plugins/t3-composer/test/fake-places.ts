import { PlaceStore, type Places } from "../src/app/machine-picker/place-store";

/** The project and machine lists as `now` has them, null while they load. Nothing is read. */
export function fakePlaces(now: () => Places | null, read = PlaceStore.prototype.read): PlaceStore {
  return Object.assign(new PlaceStore(), {
    onHand: now,
    current: () => now() ?? { projects: undefined, hosts: undefined },
    failed: () => null,
    hold: () => () => {},
    read,
  });
}

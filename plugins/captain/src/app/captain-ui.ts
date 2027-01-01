/**
 * What this window remembers about a Captain that no read answers: what the user opened, and what
 * came of their last presses. The banner, the Overview and the Plan tab share it, and it outlives
 * a pane, which bb remounts as its layout changes. What the server knows is not here: that comes
 * from its reads, on which bb keeps each write's prediction until the server's own word is in.
 */
import { createKeyedStore } from "./collapsed-storage.ts";
import type { DismissRefusal } from "./banner-dismiss.tsx";
import type { ShipState } from "./ship-check.ts";

type CaptainUi = {
  /** The item open in the Overview, by key. An answer half typed must not close under the user. */
  openItem: string | null;
  /** Whether the Overview's Snoozed list is open, and whether it is still to be brought into view. */
  snoozedOpen: boolean;
  revealSnoozed: boolean;
  /**
   * Whether a phone's banner lists all its rows, and whether a row was opened or closed there,
   * without which one left open earlier stays closed. bb opened again starts with two rows.
   */
  phoneExpanded: boolean;
  phoneChose: boolean;
  /** What came of Ship on each question, by ask id. */
  ships: ReadonlyMap<string, ShipState>;
  /** The items dismissed from this window, by key, for a page that still shows one. */
  dismissed: ReadonlySet<string>;
  /** Why the last ones could not be, and the timer that takes the reasons away. */
  refused: readonly DismissRefusal[];
  refusalTimer: number | undefined;
};

const REST: CaptainUi = {
  openItem: null,
  snoozedOpen: false,
  revealSnoozed: false,
  phoneExpanded: false,
  phoneChose: false,
  ships: new Map(),
  dismissed: new Set(),
  refused: [],
  refusalTimer: undefined,
};
const store = createKeyedStore(REST);

export const captainUi = {
  get: store.get,
  set: (captainId: string, patch: Partial<CaptainUi>): void =>
    store.update(captainId, (current) => ({ ...current, ...patch })),
  /** Tests only: forget it all, as a reload would. */
  clear: store.clear,
};

/** One part of it. A component draws again only as that part changes. */
export const useCaptainUi = <K extends keyof CaptainUi>(captainId: string, part: K): CaptainUi[K] =>
  store.useSelect((get) => get(captainId)[part]);

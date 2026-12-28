/**
 * The real banner, live in a page: `double-tap.test.ts` bundles this file and taps on what it draws.
 * It takes the reads of a fake server and keeps the calls the banner makes.
 */
import * as A from "./app-fixtures.ts";

const slots = A.loadCaptainSlots();
const FAILED = A.makeShipChecks({ status: "failed", passed: 1, failed: 2, items: [] });
const ships = [1, 2, 3].map((n) => {
  const summary = A.makeShipSummary(n === 3 ? { checks: FAILED } : {});
  const o = { id: `a${n}`, key: `ask:a${n}`, task: `BBP-${n}`, text: `Ship BBP-${n}: Change ${n}` };
  return { item: A.makeShipAsk(summary, { ...o, since: n }), summary };
});
const questions = [4, 5].map((n) =>
  A.makeAsk({ id: `a${n}`, key: `ask:a${n}`, task: `BBP-${n}`, since: n }),
);

type Scene = {
  /** Leaves a phone at the rows it shows by itself, where it otherwise shows all. */
  few?: boolean;
  /** How many tasks run, and how many updates there are. */
  tasks?: number;
  notes?: number;
  /** All three changes are ready, and there are two questions. */
  ready?: boolean;
  /** The first change comes only with `arrive`. */
  late?: boolean;
};

/**
 * Draws the banner afresh: two changes that are ready, one that is not, and a question, over
 * what else the scene has.
 */
async function mount(scene: Scene = {}): Promise<void> {
  const { few = false, tasks = 0, notes = 0, ready = false, late = false } = scene;
  A.cleanupBannerTest();
  const { banner } = await slots;
  const asks = [...ships.map(({ item }) => item), ...questions.slice(0, ready ? 2 : 1)];
  const first = asks[0]!;
  if (late) asks.shift();
  const { calls, slot } = A.renderCaptainBanner(banner, {
    asks: () => [...asks],
    notes: Array.from({ length: notes }, (_, n) => A.makeNote({ id: `n${n}`, text: `Told ${n}` })),
    tasks: Array.from({ length: tasks }, (_, n) =>
      A.makeTaskItem({ key: `RUN-${n}`, title: `Under way ${n}` }),
    ),
    rpc: {
      shipReview: ({ askId }: { askId: string }) => ({
        summary: ready ? ships[0]!.summary : ships.find(({ item }) => item.id === askId)!.summary,
        unavailableReason: null,
        liveHead: "matched",
      }),
      shipReady: ({ askIds }: { askIds: string[] }) => ({
        results: askIds.map((askId) => ({ askId, state: "answered", reason: null })),
      }),
    },
  });
  // A finger's taps are no test library's: React draws after them as it does in bb.
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
  const answers = new Set(["resolveAsk", "shipReady", "dismiss", "defer"]);
  window.captain.state = () => ({
    sent: calls.map(({ method }) => method).filter((method) => answers.has(method)),
    open: A.ui.openKey(),
    all: A.ui.fold()?.ariaExpanded === "true",
  });
  window.captain.arrive = () => {
    asks.unshift(first);
    void slot.experimental_invalidateRpc(null);
  };
  if (few || !matchMedia("(max-width: 767px)").matches) return;
  while (A.ui.fold() === null) await A.ui.settle(10);
  A.ui.fold()!.click();
}

declare global {
  interface Window {
    captain: {
      mount: typeof mount;
      /** Brings the change that was `late`, before all others. */
      arrive: () => void;
      /** The answers the banner has sent, the row that is open, and whether a phone shows all. */
      state: () => { sent: string[]; open: string | null; all: boolean };
    };
  }
}
window.captain = { mount, arrive: () => {}, state: () => ({ sent: [], open: null, all: false }) };

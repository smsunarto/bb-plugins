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
const question = A.makeAsk({ id: "a4", key: "ask:a4", task: "BBP-4", since: 4 });

/**
 * Draws the banner afresh: two changes that are ready, one that is not, and a question, over
 * `tasks` that run. A phone shows all of its rows, unless told to leave it at `few`.
 */
async function mount({ few = false, tasks = 0 } = {}): Promise<void> {
  A.cleanupBannerTest();
  const { banner } = await slots;
  const { calls } = A.renderCaptainBanner(banner, {
    asks: [...ships.map(({ item }) => item), question],
    tasks: Array.from({ length: tasks }, (_, n) =>
      A.makeTaskItem({ key: `RUN-${n}`, title: `Under way ${n}` }),
    ),
    rpc: {
      shipReview: ({ askId }: { askId: string }) => ({
        summary: ships.find(({ item }) => item.id === askId)!.summary,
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
  if (few || !matchMedia("(max-width: 767px)").matches) return;
  while (A.ui.fold() === null) await A.ui.settle(10);
  A.ui.fold()!.click();
}

declare global {
  interface Window {
    captain: {
      mount: typeof mount;
      /** The answers the banner has sent, the row that is open, and whether a phone shows all. */
      state: () => { sent: string[]; open: string | null; all: boolean };
    };
  }
}
window.captain = { mount, state: () => ({ sent: [], open: null, all: false }) };

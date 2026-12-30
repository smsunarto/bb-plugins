/**
 * The real banner, live in a page: `double-tap.test.ts` bundles this file and taps on what it draws.
 * It takes the reads of a fake server and keeps the calls the banner makes.
 */
import { createElement } from "react";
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

const plans = Array.from({ length: 12 }, (_, index) => index + 1).map((n) =>
  A.makeAsk({
    id: `a${n}`,
    key: `ask:a${n}`,
    task: `BBP-${n}`,
    since: n,
    askKind: "plan",
    text: `Approve plan ${n}`,
    options: ["Approve", "Request changes", "Hold"],
  }),
);

const guidedBy = (two: string) =>
  A.makeAsk({
    id: "a6",
    key: "ask:a6",
    task: "BBP-6",
    since: 6,
    askKind: "access",
    text: "Set up the project",
    options: [],
    steps: ["One", "Two", "Three"].map((label) => ({
      title: `Step ${label}`,
      // One is longer than the others, so the row grows and shrinks.
      body: label === "Two" ? two : "Read this.",
      action: { kind: "confirm" as const, label },
    })),
  });
const guided = guidedBy("Read this first.\n\nThen this.\n\nAnd this.");
const guidedLong = guidedBy(
  "Open the settings of the repository in your browser, go to its environments and secrets, " +
    "check that the certificate and the webhook secret are those of the deployed environment, " +
    "and look at the rules that protect its branches before you go on.",
);

type Banner = Awaited<typeof slots>["banner"];
/** As bb draws it: the plugin's root has no box, and the card goes while there is nothing in it. */
const inCard = (banner: Banner): Banner => ({
  ...banner,
  component: () =>
    createElement(
      "div",
      { "data-bb-plugin-root": "", "data-bb-plugin": "captain", className: "contents" },
      createElement(
        "section",
        { "aria-label": "captain", className: "rounded-lg border border-border empty:hidden" },
        createElement(banner.component),
      ),
    ),
});

type Scene = {
  /** Guided steps come last; `long` ones have a second step of many lines on a phone. */
  steps?: boolean | "long";
  /** Three plans, or as many as it says up to 12, in place of the changes and the questions. */
  plans?: boolean | number;
  /** Leaves a phone at the rows it shows by itself, where it otherwise shows all. */
  few?: boolean;
  /** How many tasks run, and how many updates there are. */
  tasks?: number;
  notes?: number;
  /** All three changes are ready, and there are two questions. */
  ready?: boolean;
  /** The first change comes only with `arrive`. */
  late?: boolean;
  /** So does all there is: the banner is drawn with nothing. */
  empty?: boolean;
  /** The tasks are still being read, for good, so an empty banner has nothing in it at all. */
  reading?: boolean;
  /** The banner stands in the card bb gives it, which goes while the banner is empty. */
  card?: boolean;
  /** A side panel's tab in place of the banner: `state` tells only what it has sent. */
  tab?: "overview" | "plan";
};

/**
 * Draws the banner afresh: two changes that are ready, one that is not, and a question, over
 * what else the scene has.
 */
async function mount(scene: Scene = {}): Promise<void> {
  const {
    few = false,
    tasks = 0,
    notes = 0,
    ready = false,
    late = false,
    empty = false,
    reading = false,
    card = false,
    plans: onlyPlans = 0,
    steps = false,
  } = scene;
  A.cleanupBannerTest();
  const { app, banner, overview } = await slots;
  const asks = onlyPlans
    ? plans.slice(0, onlyPlans === true ? 3 : onlyPlans)
    : [...ships.map(({ item }) => item), ...questions.slice(0, ready ? 2 : 1)];
  if (steps) asks.push(steps === "long" ? guidedLong : guided);
  let [refuses, unread, failing] = [false, false, false];
  const first = asks[0]!;
  if (late) asks.shift();
  if (empty) asks.length = 0;
  const done: null[] = [null, null, null];
  let running = Array.from({ length: tasks }, (_, n) =>
    A.makeTaskItem({ key: `RUN-${n}`, title: `Under way ${n}` }),
  );
  const fake = {
    asks: () => [...asks],
    notes: Array.from({ length: notes }, (_, n) => A.makeNote({ id: `n${n}`, text: `Told ${n}` })),
    tasks: () => {
      if (unread) throw new Error("no connection");
      return running;
    },
    rpc: {
      ...(reading && { activeTasks: () => new Promise<never>(() => {}) }),
      resolveAsk: () => {
        if (refuses) throw new Error("a1 was already answered");
        return { state: "answered", warnings: [] };
      },
      moveSteps: ({ at, mark }: { at: number; mark?: { index: number; outcome: never } }) => {
        if (mark) done[mark.index] = mark.outcome;
        return { progress: { at, outcomes: [...done] } };
      },
      finishSteps: () => ({ state: "answered", warnings: [] }),
      shipReview: ({ askId }: { askId: string }) => ({
        summary:
          failing && askId === "a2"
            ? ships[2]!.summary
            : ready
              ? ships[0]!.summary
              : ships.find(({ item }) => item.id === askId)!.summary,
        unavailableReason: null,
        liveHead: "matched",
      }),
      shipReady: ({ askIds }: { askIds: string[] }) => ({
        results: askIds.map((askId) => ({ askId, state: "answered", reason: null })),
      }),
    },
  };
  // A tab is read from its top, where the banner stands on the composer.
  document.body.style.justifyContent = scene.tab ? "start" : "";
  const draw = {
    overview: () =>
      A.renderCaptainOverview(overview, {
        rpc: { ...A.EMPTY_OVERVIEW_RPC, ...fake.rpc, asks: () => ({ items: fake.asks() }) },
      }),
    plan: () =>
      A.renderCaptainSlot(
        app.tabs.find(({ id }) => id === "plan")!,
        { threadId: A.CAPTAIN, environment: null, params: { askId: "a1" } },
        { pluginId: "captain", rpc: A.buildBannerRpc(fake) as never },
      ),
    banner: () => A.renderCaptainBanner(card ? inCard(banner) : banner, fake).slot,
  };
  const slot = draw[scene.tab ?? "banner"]();
  const calls = slot.inspection.rpcCalls;
  // A finger's taps are no test library's: React draws after them as it does in bb.
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
  const answers = new Set([
    "resolveAsk",
    "shipReady",
    "dismiss",
    "defer",
    "moveSteps",
    "finishSteps",
  ]);
  window.captain.state = () => ({
    sent: calls.map(({ method }) => method).filter((method) => answers.has(method)),
    open: A.ui.openKey(),
    all: A.ui.fold()?.ariaExpanded === "true",
  });
  const change = (make: () => void) => () => {
    make();
    void slot.experimental_invalidateRpc(null);
  };
  Object.assign(window.captain, {
    arrive: change(() => asks.unshift(first)),
    arriveLast: change(() => asks.push(questions[1]!)),
    replace: change(() => asks.splice(0, 1, questions[1]!)),
    leave: change(() => asks.pop()),
    refuse: (value: boolean) => (refuses = value),
    fail: change(() => (failing = !failing)),
    unread: change(() => (unread = !unread)),
    finish: change(() => (running = [])),
    close: () => A.cleanupBannerTest(),
  });
  if (few || scene.tab || !matchMedia("(max-width: 767px)").matches) return;
  while (A.ui.fold() === null) await A.ui.settle(10);
  A.ui.fold()!.click();
}

declare global {
  interface Window {
    captain: {
      mount: typeof mount;
      /** Brings the change that was `late`, before all others. */
      arrive: () => void;
      /** Brings one more question, after all others. */
      arriveLast: () => void;
      /** Puts another question in the place of the first. */
      replace: () => void;
      /** Takes the last question away. */
      leave: () => void;
      /** From now on the server refuses every answer, or takes them again. */
      refuse: (refuses: boolean) => void;
      /** The second change's checks fail, or pass again. */
      fail: () => void;
      /** The tasks can no longer be read, or can be again. */
      unread: () => void;
      /** Every task under way is done. */
      finish: () => void;
      /** Takes the banner off the page. */
      close: () => void;
      /** The answers the banner has sent, the row that is open, and whether a phone shows all. */
      state: () => { sent: string[]; open: string | null; all: boolean };
    };
  }
}
window.captain = { mount } as typeof window.captain;

/// <reference types="vite-plus/client" />
/**
 * The real banner over a composer, for tests of what only a page with layout can show. The page's
 * clock stands still but for `pass`, so nothing depends on how fast the machine is.
 */
import { compile } from "tailwindcss";
import tailwind from "tailwindcss/index.css?raw";
import { vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";
import controls from "../../../packages/ui/src/controls.css?raw";

// Before the banner and React load, as they keep the clock they find.
vi.useFakeTimers({ now: 1000 });
const A = await import("./app-fixtures.ts");
const { banner } = await A.loadCaptainSlots();

/** Whether this window is a phone's: see vite.browser.config.ts. */
export const PHONE = matchMedia("(pointer: coarse)").matches;

/** bb's type scale (apps/app/src/components/ui/theme.css), where it differs from Tailwind's. */
const BB_TYPE = `@theme {
  --text-2xs: 0.625rem; --text-2xs--line-height: 0.875rem;
  --text-sm: 0.8125rem;
  --text-base: 0.9375rem; --text-base--line-height: 1.375rem;
}`;
/** On a phone bb sets its type larger (theme.css). */
const TOUCH_TYPE = `@media (max-width: 767px) and (pointer: coarse) { :root {
  --text-2xs: 0.6875rem; --text-2xs--line-height: 0.9375rem;
  --text-xs: 0.875rem; --text-xs--line-height: 1.25rem;
  --text-sm: 0.9375rem; --text-sm--line-height: 1.375rem;
  --text-base: 1rem; --text-base--line-height: 1.5rem;
} }`;
/** A taller banner grows upward until it has to scroll. */
const PAGE = `body { margin: 0; height: 100vh; display: flex; flex-direction: column;
  justify-content: end; align-items: center; padding-bottom: 150px; box-sizing: border-box }
  body > div { width: min(100vw - 32px, 728px) }`;

/** The sources that draw the banner: the classes it uses are among their words. */
const sources = import.meta.glob<string>(
  ["../src/app/*.{ts,tsx}", "../../../packages/ui/src/*.{ts,tsx}", "!**/*.test.*"],
  { query: "?raw", import: "default", eager: true },
);
const { build } = await compile(`@import "tailwindcss";\n${BB_TYPE}`, {
  loadStylesheet: async () => ({ path: "tailwindcss/index.css", base: "/", content: tailwind }),
});
const style = document.createElement("style");
// Not split at a single quote, which a class can hold.
const words = Object.values(sources).flatMap((text) => text.split(/[\s"`]+/u));
style.textContent = [build([...new Set(words)].filter(Boolean)), controls, TOUCH_TYPE, PAGE].join(
  "\n",
);
document.head.append(style);

/**
 * Waits for the page's next frame, which the browser draws by its own clock: an observer hears of
 * a change only then, a `ResizeObserver` before an `IntersectionObserver` such as this one.
 */
const nextFrame = () =>
  new Promise<void>((resolve) => {
    const frame = new IntersectionObserver(() => {
      frame.disconnect();
      resolve();
    });
    frame.observe(document.documentElement);
  });
/** How long a page may go without drawing. */
const FRAME_MS = 17;
/** How long what a scene does can take to be drawn, and an observer to hear of it. */
const DRAWN_MS = 60;

/** Lets the page's clock go on for `ms`, with the frames a browser draws, and what slides arrive. */
export async function pass(ms: number) {
  let left = ms;
  for (; left > ms - DRAWN_MS && left >= FRAME_MS; left -= FRAME_MS) {
    await nextFrame();
    await vi.advanceTimersByTimeAsync(FRAME_MS);
  }
  await vi.advanceTimersByTimeAsync(left);
  for (const each of document.getAnimations())
    if (each.effect?.getComputedTiming().endTime !== Infinity) each.finish();
}
/** Lets it go on in short steps until the page is as `done` says: well within half a second. */
export async function until(done: () => boolean, what: string) {
  for (let step = 0; step < 20; step++) {
    if (done()) return pass(0);
    await pass(10);
  }
  throw new Error(`Never came: ${what}`);
}

const FAILED = A.makeShipChecks({ status: "failed", passed: 1, failed: 2, items: [] });
const ships = [1, 2, 3].map((n) => {
  const summary = A.makeShipSummary(n === 3 ? { checks: FAILED } : {});
  const o = { id: `a${n}`, key: `ask:a${n}`, task: `BBP-${n}`, text: `Ship BBP-${n}: Change ${n}` };
  return { item: A.makeShipAsk(summary, { ...o, since: n }), summary };
});
const question = A.makeAsk({ id: "a4", key: "ask:a4", task: "BBP-4", since: 4 });
const ANSWERS = new Set(["resolveAsk", "shipReady", "dismiss", "defer"]);

export interface Scene {
  /** No live review comes in, and the server is still at every check it is asked for. */
  unreviewed?: boolean;
}
/**
 * Draws the banner afresh: two changes that are ready, one that is not, and a question. A phone
 * shows all of its rows. `sent` has the answers it gave, and `fail` has the second change's checks
 * fail, or pass again.
 */
export async function drawBanner({ unreviewed = false }: Scene = {}) {
  A.cleanupBannerTest();
  let failing = false;
  const never = new Promise<never>(() => {});
  const { slot, calls } = A.renderCaptainBanner(banner, {
    asks: [...ships.map(({ item }) => item), question],
    rpc: {
      shipReview: ({ askId }: { askId: string }) =>
        unreviewed
          ? never
          : {
              summary: (failing && askId === "a2"
                ? ships[2]!
                : ships.find(({ item }) => item.id === askId)!
              ).summary,
              unavailableReason: null,
              liveHead: "matched",
              readAt: 1,
            },
      shipReady: ({ askIds }: { askIds: string[] }) =>
        unreviewed
          ? never
          : { results: askIds.map((askId) => ({ askId, state: "answered", reason: null, at: 1 })) },
    },
  });
  // A finger's taps are no test library's: React draws after them as it does in bb.
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
  if (PHONE) {
    await until(() => A.ui.fold() !== null, "the button that shows all rows");
    A.ui.fold()!.click();
  }
  return {
    sent: () => calls.map(({ method }) => method).filter((method) => ANSWERS.has(method)),
    fail: () => {
      failing = !failing;
      void slot.experimental_invalidateRpc(null);
    },
  };
}

export type Point = { x: number; y: number };
declare module "vitest/browser" {
  interface BrowserCommands {
    /** In vite.browser.config.ts. */
    tap: (x: number, y: number) => Promise<void>;
  }
}
/** Presses whatever is at a point, with the mouse or a finger. */
export const click = (position: Point) =>
  userEvent.click(document.documentElement, { position, force: true });
export const tap = ({ x, y }: Point) => commands.tap(x, y);

/** Changes how wide the window is. */
export const resize = (width: number) => page.viewport(width, innerHeight);

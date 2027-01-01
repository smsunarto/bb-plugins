// @vitest-environment jsdom
/** The banner on a phone: two rows of a list until the user asks for all, and what holds that. */
import { act, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type { NoteItem, QueueItem } from "../core/queue.ts";
import type { CaptainTaskItem } from "../contract/rpc.ts";
import * as A from "../../test/app-fixtures.ts";

const U = A.ui;
const { CAPTAIN } = A;
const { banner } = await A.loadCaptainSlots();

/** The window, which decides what is a phone, and the pointer and motion, which do not. */
const screen = { width: 390, coarse: true, still: false };
let media: ReturnType<typeof A.mockMatchMedia>;
beforeEach(() => {
  Object.assign(screen, { width: 390, coarse: true, still: false });
  media = A.mockMatchMedia((query) => {
    const max = /max-width: (\d+)px/u.exec(query);
    if (max) return screen.width <= Number(max[1]);
    if (query.includes("reduced-motion")) return screen.still;
    return query.includes("coarse") && screen.coarse;
  });
});
afterEach(() => (A.cleanupBannerTest(), media.restore(), vi.restoreAllMocks()));

const question = (n: number) =>
  A.makeAsk({ id: `a${n}`, text: `Question ${n}`, task: `BBP-${n}`, since: 1_000 + n });
const note = A.makeNote({ text: "An answer", detail: "All of it." });

type Server = { asks: QueueItem[]; notes: NoteItem[]; tasks: CaptainTaskItem[] };
const EMPTY: Server = { asks: [], notes: [], tasks: [] };
/** The banner over what the server holds, which a test may change. */
function render(holds: Partial<Server>, rpc: Record<string, (...args: never[]) => unknown> = {}) {
  const server: Server = { ...EMPTY, ...holds };
  const view = A.renderCaptainBanner(banner, {
    asks: () => server.asks,
    notes: () => server.notes,
    tasks: () => server.tasks,
    captains: [CAPTAIN, "thr_other"],
    rpc,
  });
  const to = (next: Partial<Server>) => {
    Object.assign(server, next);
    return act(() => view.slot.experimental_invalidateRpc(null));
  };
  return { ...view, server, to };
}

/** The rows on show, by title, and an open one by its key. */
const rows = () =>
  [...document.querySelectorAll<HTMLElement>("[data-captain-rows] > li:not([hidden])")].map((row) =>
    row.dataset["open"] === ""
      ? `open ${row.dataset["captainItem"]}`
      : row.querySelector("[data-captain-title]")!.textContent,
  );
const shows = (...titles: string[]) => waitFor(() => expect(rows()).toEqual(titles));
const list = () => U.selectedTab();
const fold = () => U.fold()!;
const tapFold = () => fireEvent.click(fold());
const questions = (...ns: number[]) => ns.map((n) => `Question ${n}`);
const asks = (...ns: number[]) => ns.map(question);
const running = (count: number) =>
  Array.from({ length: count }, (_, n) =>
    A.makeTaskItem({ key: `RUN-${n + 1}`, title: `Under way ${n + 1}` }),
  );
const under = (...ns: number[]) => ns.map((n) => `Under way ${n}`);

describe("the control", () => {
  test("the second of two taps at one place falls on no row", async () => {
    render({ asks: asks(1, 2, 3) });
    await shows(...questions(1, 2));
    const row = () => U.row("ask:a1").querySelector("button")!;
    U.mouse(fold(), 1, { x: 340, at: 1_000 });
    U.mouse(row(), 1, { x: 340, at: 1_300 });
    expect(U.openKey()).toBeNull();
    U.mouse(row(), 1, { x: 340, at: 1_900 });
    expect(U.openKey()).toBe("ask:a1");
  });
});

describe("a question that arrives", () => {
  test("waits while an update is open", async () => {
    const { to, slot } = render({ notes: [note], tasks: running(1) });
    await slot.findByRole("tab", { name: /^Updates/u });
    U.pickTab(slot, /^Updates/u);
    U.toggleRow(note.key);
    await to({ asks: asks(1) });
    await slot.findByRole("tab", { name: /^Needs you/u });
    expect(list()).toBe("Updates1");
    expect(U.openKey()).toBe(note.key);
  });
});

describe("the slide", () => {
  /** jsdom has no animations: stands in for the browser's, and says what ran. */
  function watchSlides() {
    const slides: { height: string[]; end: () => void }[] = [];
    Object.assign(Element.prototype, {
      getAnimations: () => [],
      animate: vi.fn((frames: { height: string[] }) => {
        const slide = { onfinish: null as (() => void) | null };
        slides.push({ height: frames.height, end: () => slide.onfinish?.() });
        return slide;
      }),
    });
    return slides;
  }
  afterEach(() => {
    for (const name of ["animate", "getAnimations"])
      Reflect.deleteProperty(Element.prototype, name);
  });

  test("runs for the control alone, and not with reduced motion", async () => {
    const slides = watchSlides();
    const { to, slot } = render({ tasks: running(4), notes: [note] });
    await shows(...under(1, 2));
    const body = () => document.querySelector<HTMLElement>("[data-captain-body]")!;
    await to({ tasks: running(5) });
    await slot.findByRole("button", { name: "More, show all 5" });
    U.pickTab(slot, /^Updates/u);
    U.pickTab(slot, /^Running/u);
    expect(slides).toHaveLength(0);
    tapFold();
    expect(slides).toHaveLength(1);
    expect(rows()).toHaveLength(5);
    tapFold();
    expect(slides).toHaveLength(2);
    // The rows that go are drawn until the list has slid over them.
    expect(rows()).toHaveLength(2);
    expect(body().dataset["captainSliding"]).toBe("");
    slides[1]!.end();
    expect(body().dataset["captainSliding"]).toBeUndefined();

    screen.still = true;
    media.fire();
    tapFold();
    expect(rows()).toHaveLength(5);
    expect(slides).toHaveLength(2);
  });
});

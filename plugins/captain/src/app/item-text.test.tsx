// @vitest-environment jsdom
import { act, fireEvent, waitFor } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as A from "../../test/app-fixtures.ts";

// The SDK test lightbox renders only an image. Exercise its callbacks across a portal.
vi.mock(import("@get-bb/plugin-sdk/app"), async (original) => {
  const { createPortal } = await import("react-dom");
  const { RenderedMarkdown } = await import("../../test/rendered-markdown.ts");
  return {
    ...(await original()),
    Markdown: RenderedMarkdown as never,
    experimental_ImageLightbox: (props) =>
      createPortal(
        <dialog open aria-label={props.title}>
          <img src={props.imageSrc ?? undefined} alt={props.imageAlt} />
          <span>{props.navigationStatus}</span>
          {props.hasMultipleImages && (
            <>
              <button type="button" onClick={props.onPrevious} disabled={props.previousDisabled}>
                Previous
              </button>
              <button type="button" onClick={props.onNext} disabled={props.nextDisabled}>
                Next
              </button>
            </>
          )}
          <button type="button" onClick={props.onClose}>
            Close
          </button>
        </dialog>,
        document.body,
      ),
  };
});

const { CAPTAIN, itemImage } = A;
const { banner, overview } = await A.loadCaptainSlots();
const { forgetImages, ItemText } = await import("./item-text.tsx");
const { SurfaceLive } = await import("./elapsed.tsx");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
});
afterEach(() => {
  A.cleanupBannerTest();
  forgetImages();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const lost = () => Promise.reject(new TypeError("Failed to fetch"));
const answers = (status: number, type = "image/png") => {
  return async () => new Response(null, { status, headers: { "Content-Type": type } });
};
const ONE = `Before\n\n${itemImage("1", "one")}\n\nAfter`;

/** A question whose detail is `detail`. */
function mount(detail = ONE, check: () => Promise<Response> = answers(200)) {
  const status = vi.spyOn(globalThis, "fetch").mockImplementation(check);
  const view = A.renderCaptainBanner(banner, {
    asks: [{ ...A.makeAsk(), detail }],
    rpc: A.imageRpc,
  });
  return { ...view, status, results: () => view.inputsOf("itemImageResult") };
}
type View = Pick<ReturnType<typeof mount>, "slot" | "results">;
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const comeOnline = () => act(async () => void window.dispatchEvent(new Event("online")));
const result = (id: string, reason?: string) => ({
  captainId: CAPTAIN,
  id: id.repeat(64),
  loaded: !reason,
  ...(reason && { reason }),
});
const saved = (view: View, ...expected: unknown[]) =>
  waitFor(() => expect(view.results()).toEqual(expected));
const find = ({ slot }: View, name = "one") => slot.findByAltText(name);
/** The frame an image loads into, and the button on it once there is something to press. */
const box = async (view: View, name = "one") =>
  (await find(view, name)).closest<HTMLElement>("[data-captain-image]")!;
const press = async (view: View, name = "one") =>
  fireEvent.click((await box(view, name)).querySelector("button")!);
/** Fails the image and every retry it makes by itself, up to `times`. */
async function failImage(view: View, times = 3) {
  for (let i = 0; i < times; i++) {
    fireEvent.error(await find(view));
    if (i < times - 1) await advance(4000);
  }
}
/** Lets time pass while every image the page puts up fails. */
async function failFor(view: View, seconds: number) {
  for (let i = 0; i < seconds; i++) {
    const img = view.slot.queryByAltText("one");
    if (img) fireEvent.error(img);
    await advance(1000);
  }
}

test("an image sits between the paragraphs its writer put it between", async () => {
  const view = mount();
  const img = await find(view);
  expect(img.getAttribute("src")).toMatch(/^\/api\/v1\/plugins\/captain\/http\/image\?captainId=/u);
  const paragraphs = [...view.slot.getByTestId("bb-markdown").children];
  expect(paragraphs.map((p) => p.contains(img))).toEqual([false, true, false]);
  expect(paragraphs[1]!.querySelector("code")!.style.display).toBe("none");
  fireEvent.load(img);
  await saved(view, result("1"));
  expect(view.status).not.toHaveBeenCalled();
});

test("its caption is its alt text and tooltip", async () => {
  const caption = "The row [after] the `fix`";
  const view = mount(itemImage("1", caption));
  expect((await box(view, caption)).title).toBe(caption);
});

test("images on one line share a row, and one among words stays among them", async () => {
  const view = mount(
    `${itemImage("1", "one")} ${itemImage("2", "two")}\n\nSee ${itemImage("3", "three")} here`,
  );
  const row = (await box(view, "one")).parentElement!;
  expect(row).toBe((await box(view, "two")).parentElement);
  A.ui.tokens(row, "flex flex-wrap");
  const three = await box(view, "three");
  expect(three.className).toContain("inline-flex");
  expect(three.closest("p")!.textContent).toMatch(/^See .* here$/u);
});

test("a loading image is a still, empty box of its final size, and a tap does nothing", async () => {
  const view = mount();
  const img = await find(view);
  const frame = await box(view);
  const shape = () => frame.getAttribute("style") + frame.className;
  const loading = shape();
  expect(Number.parseFloat(frame.style.aspectRatio)).toBeCloseTo(16 / 9);
  expect(frame.style.maxHeight).toContain("--captain-image-max");
  expect(frame.querySelector("button")).toBeNull();
  expect(frame.textContent).toBe("");
  expect(frame.outerHTML).not.toMatch(/animate|skeleton/iu);
  expect(img.className).toContain("invisible");
  fireEvent.click(frame);
  await advance(120_000);
  expect(await find(view)).toBe(img);
  expect(view.slot.queryByRole("dialog")).toBeNull();
  expect(view.slot.queryByText("Retry")).toBeNull();
  // It loads into the same box.
  fireEvent.load(img);
  expect(await box(view)).toBe(frame);
  expect(shape()).toBe(loading);
  expect(img.className).not.toContain("invisible");
});

test("a slow image is one request, however long it takes", async () => {
  const view = mount();
  const img = await find(view);
  await advance(10 * 60_000);
  await comeOnline();
  expect(await find(view)).toBe(img);
  fireEvent.load(img);
  await saved(view, result("1"));
  expect(view.status).not.toHaveBeenCalled();
});

test("a failed image tries again by itself and saves nothing when a try works", async () => {
  const view = mount();
  await failImage(view, 2);
  await advance(4000);
  expect(view.slot.queryByText("Retry")).toBeNull();
  fireEvent.load(await find(view));
  await saved(view, result("1"));
  expect(view.status).not.toHaveBeenCalled();
});

test("an image the server refuses is saved once with its status, only after every try", async () => {
  const view = mount(ONE, answers(404));
  const shape = (await box(view)).getAttribute("style");
  await failImage(view, 2);
  expect(view.results()).toEqual([]);
  expect(view.status).not.toHaveBeenCalled();
  await advance(4000);
  fireEvent.error(await find(view));
  const retry = await view.slot.findByRole("button", { name: "Retry image: one" });
  expect(view.results()).toEqual([result("1", "HTTP 404")]);
  expect(view.status).toHaveBeenCalledTimes(1);
  // It keeps its place, and amber is under 4.5:1 on a fill in bb's light theme.
  const frame = retry.closest("[data-captain-image]")!;
  expect(frame.getAttribute("style")).toBe(shape);
  expect(frame.className).toContain("text-warning-text");
  expect(frame.className).not.toContain("bg-");
  await advance(10 * 60_000);
  expect(view.slot.queryByAltText("one")).toBeNull();
  fireEvent.click(retry);
  fireEvent.load(await find(view));
  await saved(view, result("1", "HTTP 404"), result("1"));
});

test("an image that arrives but does not decode says so", async () => {
  const view = mount();
  await failImage(view, 4);
  await view.slot.findByText("Retry");
  expect(view.results()).toEqual([result("1", "decode failed")]);
});

test.each<[string, () => Promise<Response>]>([
  ["there is no server", lost],
  ["a reload cuts the image off", answers(500, "application/json")],
  ["the plugin is restarting", answers(503, "application/json")],
  ["a proxy answers 502", answers(502)],
  ["a proxy answers 504", answers(504)],
  [
    "a sign-in redirects",
    // What a browser returns for a redirect it was told not to follow.
    async () =>
      ({ type: "opaqueredirect", status: 0, headers: new Headers(), body: null }) as Response,
  ],
  ["an HTML page answers", answers(200, "TEXT/HTML; charset=utf-8")],
  ["the sign-in page answers", answers(401, "text/html; charset=utf-8")],
  ["the sign-in error answers", answers(401, "application/json")],
])("while %s, an image keeps trying slowly and loads once it can", async (_, check) => {
  const view = mount(ONE, check);
  await find(view);
  await failFor(view, 10);
  await view.slot.findByText("Retry");
  const checks = view.status.mock.calls.length;
  await failFor(view, 10 * 60);
  const tries = view.status.mock.calls.length - checks;
  expect(tries).toBeGreaterThan(20);
  expect(tries).toBeLessThanOrEqual(40);
  expect(view.results()).toEqual([]);
  for (const [, init] of view.status.mock.calls) expect(init?.redirect).toBe("manual");
  // The browser never says it was offline.
  for (let i = 0; i < 16 && !view.slot.queryByAltText("one"); i++) await advance(1000);
  fireEvent.load(await find(view));
  await saved(view, result("1"));
  expect(view.slot.queryByText("Retry")).toBeNull();
});

test("coming online during the status check starts over at once", async () => {
  const doomed = A.deferred<never>();
  const view = mount(ONE, () => doomed.promise);
  await failImage(view);
  await waitFor(() => expect(view.status).toHaveBeenCalledTimes(1));
  await comeOnline();
  const img = await find(view);
  // The old request fails after the new one began, and changes nothing.
  await act(async () => doomed.reject(new Error("away")));
  expect(await find(view)).toBe(img);
  fireEvent.load(img);
  await saved(view, result("1"));
});

/** Whether the browser says the page is on screen. */
const showPage = (state: "visible" | "hidden") =>
  act(async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  });

test("a hidden page stops trying, and tries at once when it shows again", async () => {
  const view = mount(ONE, lost);
  await find(view);
  await failFor(view, 10);
  for (let i = 0; i < 16 && view.slot.queryByAltText("one"); i++) await advance(1000);
  await showPage("hidden");
  const checks = view.status.mock.calls.length;
  await advance(60 * 60_000);
  expect(view.status.mock.calls).toHaveLength(checks);
  expect(view.slot.queryByAltText("one")).toBeNull();
  await showPage("visible");
  fireEvent.load(view.slot.getByAltText("one"));
  await saved(view, result("1"));
});

test("a surface that hides, such as the Overview tab, stops its images trying", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(lost);
  function Surface() {
    const [live, setLive] = useState(true);
    return (
      <SurfaceLive value={live}>
        <button type="button" onClick={() => setLive(!live)}>
          Switch tab
        </button>
        <ItemText captainId={CAPTAIN} content={ONE} />
      </SurfaceLive>
    );
  }
  const slot = A.renderCaptainSlot({ component: Surface } as never, {} as never, {
    rpc: A.imageRpc as never,
  });
  const view = { slot, results: () => A.ui.inputsOf(slot, "itemImageResult") } as unknown as View;
  await find(view);
  await failFor(view, 10);
  fireEvent.click(slot.getByText("Switch tab"));
  await advance(60 * 60_000);
  expect(slot.queryByAltText("one")).toBeNull();
  fireEvent.click(slot.getByText("Switch tab"));
  fireEvent.load(slot.getByAltText("one"));
  await saved(view, result("1"));
});

test("the same image twice loads, fails and retries each on its own", async () => {
  const view = mount(`${itemImage("1", "one")}\n\nand\n\n${itemImage("1", "again")}`, answers(404));
  const shown = await find(view, "again");
  fireEvent.load(shown);
  await failImage(view);
  await view.slot.findByText("Retry");
  // Opening it renders the text again.
  await press(view, "again");
  expect(view.slot.getAllByAltText("again")[0]).toBe(shown);
  expect(shown.className).not.toContain("invisible");
});

test("an image shown before paints at once, and still clears a failure saved since", async () => {
  const first = mount();
  fireEvent.load(await find(first));
  first.slot.unmount();
  const again = mount();
  const img = await find(again);
  expect(img.className).not.toContain("invisible");
  fireEvent.load(img);
  await saved(again, result("1"));
});

test("leaving while the status is checked leaves no timer, listener or saved error", async () => {
  const late = A.deferred<Response>();
  const added = vi.spyOn(window, "addEventListener");
  const view = mount(ONE, () => late.promise);
  await failImage(view);
  const online = added.mock.calls.filter(([type]) => type === "online");
  const ended = online.map(([, , options]) => (options as { signal: AbortSignal }).signal);
  expect(ended.filter((signal) => !signal.aborted)).toHaveLength(1);
  view.slot.unmount();
  expect(ended.every((signal) => signal.aborted)).toBe(true);
  late.resolve(new Response(null, { status: 404 }));
  await comeOnline();
  await advance(120_000);
  expect(view.results()).toEqual([]);
});

test("the lightbox steps through the item's loaded images and returns focus", async () => {
  const view = mount(
    `${itemImage("1", "one")}\n\n${itemImage("2", "two")}\n\n${itemImage("3", "three")}`,
  );
  fireEvent.load(await find(view, "one"));
  fireEvent.load(await find(view, "three"));
  const opener = view.slot.getByRole("button", { name: "Open image: one" });
  fireEvent.click(opener);
  // The page and the lightbox each show it, from one address.
  const [small, large] = view.slot.getAllByAltText("one");
  expect(large!.getAttribute("src")).toBe(small!.getAttribute("src"));
  expect(view.slot.getByText("1 / 2")).toBeTruthy();
  fireEvent.click(view.slot.getByRole("button", { name: "Next" }));
  expect(view.slot.getAllByAltText("three")).toHaveLength(2);
  expect(view.slot.getByText("2 / 2")).toBeTruthy();
  fireEvent.click(view.slot.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(document.activeElement).toBe(opener));
  expect(view.status).not.toHaveBeenCalled();
});

test.each([
  ["another site's image", "![x](https://evil.example/a.png)"],
  ["another plugin's route", "![x](/api/v1/plugins/other/http/a.png)"],
  ["another Captain's image", itemImage("1", "x").replace(CAPTAIN, "thr_other")],
])("%s loads nothing", async (_, detail) => {
  const view = mount(`Look\n\n${detail}\n\n${itemImage("2", "mine")}`);
  await find(view, "mine");
  expect(view.slot.queryByAltText("x")).toBeNull();
  expect([...document.querySelectorAll("img")].map((img) => img.alt)).toEqual(["mine"]);
  // Its address is still there to press.
  expect(view.slot.getByText("x").closest("a")).not.toBeNull();
});

test("StrictMode and a new text leave one copy of each image and no trace of the old", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(lost);
  const texts = [
    ONE,
    `New\n\n${itemImage("2", "two")}\n\n${itemImage("3", "three")}`,
    "Only words",
  ];
  function Surface() {
    const [at, setAt] = useState(0);
    return (
      <>
        <button type="button" onClick={() => setAt(at + 1)}>
          Next text
        </button>
        <ItemText captainId={CAPTAIN} content={texts[at]!} />
      </>
    );
  }
  const Strict = () => (
    <StrictMode>
      <Surface />
    </StrictMode>
  );
  const slot = A.renderCaptainSlot({ component: Strict } as never, {} as never, {
    rpc: A.imageRpc as never,
  });
  await slot.findByAltText("one");
  expect(slot.container.querySelectorAll("[data-captain-images]")).toHaveLength(1);
  fireEvent.click(slot.getByText("Next text"));
  await slot.findByAltText("three");
  expect(slot.queryByAltText("one")).toBeNull();
  expect(slot.container.querySelectorAll("[data-captain-images]")).toHaveLength(2);
  fireEvent.click(slot.getByText("Next text"));
  expect(slot.container.querySelectorAll("img, [data-captain-images]")).toHaveLength(0);
});

const NOTE = {
  ...A.makeNote({ id: "n1", noteKind: "result", text: "Done", task: "BBP-12" }),
  detail: `Words\n\n${itemImage("1", "one")} ${itemImage("2", "two")}`,
};

test("a collapsed note shows line-high thumbnails, and More says how many images it opens", async () => {
  const observer = A.mockResizeObserver();
  const { slot } = A.renderCaptainBanner(banner, { notes: [NOTE], rpc: A.imageRpc });
  const frame = (await slot.findByAltText("one")).closest<HTMLElement>("[data-captain-image]")!;
  A.ui.tokens(frame, "h-[1lh] align-top");
  expect(frame.querySelector("button")).toBeNull();
  observer.notify();
  const more = await slot.findByRole("button", { name: "More · 2 images" });
  fireEvent.load(await slot.findByAltText("one"));
  fireEvent.click(more);
  // The same images, now large enough to read and to press.
  expect(frame.contains(slot.getByAltText("one"))).toBe(true);
  expect(frame.querySelector("button")).not.toBeNull();
  expect(frame.className).not.toContain("1lh");
  expect(frame.style.maxHeight).toContain("--captain-image-max");
  // The panel scrolls them, not a second ten-line box inside it.
  expect(frame.closest("[data-detail-box]")!.className).not.toMatch(/max-h-\[10lh\]/u);
  expect(slot.getByRole("button", { name: "Less" })).toBeTruthy();
});

test("a question's images are large at once, with nothing to open", async () => {
  const observer = A.mockResizeObserver();
  const view = mount();
  expect((await box(view)).style.aspectRatio).not.toBe("");
  observer.notify();
  expect(view.slot.queryByRole("button", { name: /^More/u })).toBeNull();
});

test("a plan's preview shows thumbnails, and both ways to open it say what it holds", async () => {
  const detail = `# Plan\n\n${itemImage("1", "one")}`;
  const { slot } = A.renderCaptainBanner(banner, {
    asks: [{ ...A.makeAsk(), askKind: "plan", options: [], detail }],
    rpc: A.imageRpc,
  });
  const frame = (await slot.findByAltText("one")).closest<HTMLElement>("[data-captain-image]")!;
  expect(frame.className).toContain("h-[1lh]");
  expect(slot.getByRole("button", { name: /^Read full plan · 1 image/u })).toBeTruthy();
  // The stand-in shown while bb's Markdown loads has the caption, not the address.
  const reserve = document.querySelector("[data-plan-reserve]")!;
  expect(reserve.textContent).toBe("Planone");
  fireEvent.click(slot.getByRole("button", { name: "Read plan · 1 image" }));
  expect(frame.className).not.toContain("1lh");
});

test("a related note shows its images in its own text", async () => {
  const { slot } = A.renderCaptainBanner(banner, {
    asks: [{ ...A.makeAsk(), task: "BBP-12" }],
    notes: [NOTE],
    rpc: A.imageRpc,
  });
  fireEvent.click(await slot.findByText(/related note/u));
  const img = await slot.findByAltText("one");
  expect(img.closest("p")).toBe((await slot.findByAltText("two")).closest("p"));
  expect(img.closest<HTMLElement>("[data-captain-image]")!.style.maxHeight).toContain(
    "--captain-image-max",
  );
});

test("Overview shows an answer's images in its text", async () => {
  const slot = A.renderCaptainOverview(overview, {
    rpc: {
      ...A.EMPTY_OVERVIEW_RPC,
      asks: () => ({ items: [{ ...A.makeAsk(), detail: ONE }] }),
      ...A.imageRpc,
    },
  });
  fireEvent.click(await slot.findByRole("button", { name: /Pick the cache backend/u }));
  const paragraphs = [...(await slot.findByTestId("bb-markdown")).children];
  expect(paragraphs.map((p) => p.contains(slot.getByAltText("one")))).toEqual([false, true, false]);
});

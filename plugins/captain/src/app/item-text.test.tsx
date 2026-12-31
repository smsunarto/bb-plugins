// @vitest-environment jsdom
import type { ExperimentalImageLightboxProps } from "@get-bb/plugin-sdk/app";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import * as A from "../../test/app-fixtures.ts";

// The SDK test lightbox renders only an image. Exercise its callbacks across a portal.
vi.mock(import("@get-bb/plugin-sdk/app"), async (original) => {
  const { createPortal } = await import("react-dom");
  const { RenderedMarkdown } = await import("../../test/rendered-markdown.ts");
  return {
    ...(await original()),
    Markdown: RenderedMarkdown as never,
    experimental_ImageLightbox: (props: ExperimentalImageLightboxProps) =>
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
const { forgetImages, ItemText, statusOf } = await import("./item-text.tsx");
const { SurfaceLive } = await import("./elapsed.tsx");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
});
afterEach(() => {
  A.cleanupBannerTest();
  forgetImages();
  // jsdom schedules rendering on setTimeout. Flush the frame queued by unmount
  // before discarding the fake clock or later focus callbacks never run.
  vi.advanceTimersByTime(34);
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
/** The image is on the page, and nothing was reported, as nothing was wrong. */
const loaded = async (view: View, name = "one") => {
  await view.slot.findByRole("button", { name: `Open image: ${name}` });
  expect(view.results()).toEqual([]);
};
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
/** Lets time pass while every image the page puts up fails (steps at the 15s outage cadence once past initial retries). */
async function failFor(view: View, seconds: number) {
  let elapsed = 0;
  while (elapsed < seconds) {
    const img = view.slot.queryByAltText("one");
    if (img) {
      fireEvent.error(img);
      // Let statusOf() settle so the 15 s retry timer is armed before stepping past it.
      await advance(0);
    }
    const step = elapsed < 10 ? 1 : Math.min(15, seconds - elapsed);
    await advance(step * 1000);
    elapsed += step;
  }
}

test("an image sits between the paragraphs its writer put it between", async () => {
  const view = mount();
  const img = await find(view);
  expect(img.getAttribute("src")).toMatch(/^\/api\/v1\/plugins\/captain\/http\/image\?captainId=/u);
  const [before, after] = view.slot.getAllByTestId("bb-markdown");
  expect([before!, after!].map((text) => text.textContent!.trim())).toEqual(["Before", "After"]);
  A.ui.follows(before!, img);
  A.ui.follows(img, after!);
  fireEvent.load(img);
  await loaded(view);
  expect(view.status).not.toHaveBeenCalled();
});

test("its caption is its alt text and tooltip", async () => {
  const caption = "The row [after] the `fix`";
  const view = mount(itemImage("1", caption));
  expect((await box(view, caption)).title).toBe(caption);
});

test("images on one line, or on lines in a row, share a row", async () => {
  const view = mount(
    `${itemImage("1", "one")} ${itemImage("2", "two")}\n${itemImage("3", "three")}\n\n${itemImage("4", "four")}`,
  );
  const row = (await box(view, "one")).parentElement!;
  A.ui.tokens(row, "flex flex-wrap");
  expect([...row.children]).toEqual([
    await box(view, "one"),
    await box(view, "two"),
    await box(view, "three"),
  ]);
  expect((await box(view, "four")).parentElement).not.toBe(row);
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
  await loaded(view);
  expect(view.status).not.toHaveBeenCalled();
});

test("a failed image tries again by itself and saves nothing when a try works", async () => {
  const view = mount();
  await failImage(view, 2);
  await advance(4000);
  expect(view.slot.queryByText("Retry")).toBeNull();
  fireEvent.load(await find(view));
  await loaded(view);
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

test("transient server, proxy, and sign-in responses are treated as outages rather than file errors", async () => {
  const outages: [string, () => Promise<Response>][] = [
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
  ];
  for (const [label, check] of outages) {
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(check);
    expect(await statusOf("/img", new AbortController().signal), label).toBeNull();
    expect(spy.mock.calls[0]?.[1]).toMatchObject({ method: "HEAD", redirect: "manual" });
    spy.mockRestore();
  }
  const notFound = vi.spyOn(globalThis, "fetch").mockImplementation(answers(404));
  expect(await statusOf("/img", new AbortController().signal)).toBe(404);
  notFound.mockRestore();
});

test("while there is an outage, an image keeps trying slowly and loads once it can", async () => {
  const view = mount(ONE, lost);
  await find(view);
  await failFor(view, 10);
  await view.slot.findByText("Retry");
  const checks = view.status.mock.calls.length;
  await failFor(view, 10 * 60);
  const tries = view.status.mock.calls.length - checks;
  expect(tries).toBeGreaterThan(20);
  expect(tries).toBeLessThanOrEqual(40);
  expect(view.results()).toEqual([]);
  for (const [, init] of view.status.mock.calls)
    expect(init).toMatchObject({ method: "HEAD", redirect: "manual" });
  // The browser never says it was offline.
  if (!view.slot.queryByAltText("one")) await advance(15_000);
  fireEvent.load(await find(view));
  await loaded(view);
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
  await loaded(view);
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
  await loaded(view);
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
  await loaded(view);
});

test("the same image twice loads, fails and retries each on its own", async () => {
  const view = mount(`${itemImage("1", "one")}\n\nand\n\n${itemImage("1", "again")}`, answers(404));
  const shown = await find(view, "again");
  fireEvent.load(shown);
  await failImage(view);
  await view.slot.findByText("Retry");
  // Opening it renders the text again.
  await press(view, "again");
  expect(await view.slot.findByRole("dialog", { name: "again" })).toBeTruthy();
  expect(view.slot.getAllByAltText("again")[0]).toBe(shown);
  expect(shown.className).not.toContain("invisible");
});

test("an image shown before paints at once, and a page clears a failure another page saved", async () => {
  const first = mount();
  fireEvent.load(await find(first));
  await loaded(first);
  first.slot.unmount();
  const again = mount(ONE.replace("&h=900)", "&h=900&failed=1)"));
  const img = await find(again);
  expect(img.className).not.toContain("invisible");
  expect(img.getAttribute("src")).not.toContain("failed");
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
  fireEvent.click(view.slot.getByRole("button", { name: "Previous" }));
  expect(view.slot.getByText("1 / 2")).toBeTruthy();
  fireEvent.click(view.slot.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(document.activeElement).toBe(opener));
  expect(view.status).not.toHaveBeenCalled();
});

test("the lightbox can step to an image that loads while it is open", async () => {
  // Both have one address, and only the second copy loads.
  const view = mount(`${itemImage("1", "one")}\n\nand\n\n${itemImage("1", "again")}`);
  fireEvent.load(await find(view, "one"));
  fireEvent.click(view.slot.getByRole("button", { name: "Open image: one" }));
  expect(view.slot.queryByText("1 / 2")).toBeNull();
  fireEvent.load(await find(view, "again"));
  expect(await view.slot.findByText("1 / 2")).toBeTruthy();
});

test("a new text closes the lightbox, and none opens it again", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(lost);
  const texts = [ONE, "Only words", ONE];
  function Surface() {
    const [at, setAt] = useState(0);
    return (
      <>
        <button type="button" onClick={() => setAt(at + 1)}>
          Edit
        </button>
        <ItemText captainId={CAPTAIN} content={texts[at]!} />
      </>
    );
  }
  const slot = A.renderCaptainSlot({ component: Surface } as never, {} as never, {
    rpc: A.imageRpc as never,
  });
  fireEvent.load(await slot.findByAltText("one"));
  fireEvent.click(slot.getByRole("button", { name: "Open image: one" }));
  expect(await slot.findByRole("dialog")).toBeTruthy();
  fireEvent.click(slot.getByText("Edit"));
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  fireEvent.click(slot.getByText("Edit"));
  fireEvent.load(await slot.findByAltText("one"));
  expect(slot.queryByRole("dialog")).toBeNull();
});

test("an open image owns the keys, and closing it answers nothing", async () => {
  const { slot, inputsOf } = A.renderShipBanner(banner, {
    ask: { detail: `Why\n\n${itemImage("1", "one")}` },
    rpc: A.imageRpc,
  });
  await A.ui.findId(slot, "captain-needs-you");
  A.ui.toggleRow("ask:a1");
  fireEvent.load(await slot.findByAltText("one"));
  A.ui.clickBtn(slot, "Open image: one");
  const viewer = await slot.findByRole("dialog", { name: "one" });
  const close = A.ui.btn(viewer, "Close");
  act(() => close.focus());
  for (const key of ["1", "e", "j", "ArrowRight", "Enter"]) A.ui.key(close, key);
  // The question stays as it was behind the image.
  expect(A.ui.openKey()).toBe("ask:a1");
  fireEvent.click(close);
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  await waitFor(() => A.ui.focused(A.ui.btn(slot, "Open image: one")));
  for (const method of ["resolveAsk", "shipReady", "defer", "dismiss"])
    expect(inputsOf(method)).toEqual([]);
});

test("an image left open does not open again on the next question", async () => {
  const asks = ["one", "two"].map((name, i) =>
    A.makeAsk({ id: `a${i + 1}`, text: name, detail: itemImage(String(i + 1), name) }),
  );
  const { slot } = A.renderCaptainBanner(banner, { asks: () => [...asks], rpc: A.imageRpc });
  await A.ui.findId(slot, "captain-needs-you");
  A.ui.toggleRow("ask:a1");
  fireEvent.load(await slot.findByAltText("one"));
  A.ui.clickBtn(slot, "Open image: one");
  await slot.findByRole("dialog", { name: "one" });
  // The first is answered elsewhere, and the one left opens by itself.
  asks.shift();
  await act(() => slot.experimental_invalidateRpc(null));
  await slot.findByAltText("two");
  expect(A.ui.openKey()).toBe("ask:a2");
  expect(slot.queryByRole("dialog")).toBeNull();
});

test("everything but this Captain's images is bb's Markdown to draw", async () => {
  const before = `Look\n\n![x](https://a.example/a.png)\n${itemImage("1", "x").replace(CAPTAIN, "thr_other")}`;
  const after = `<b>One</b>\n\n\`\`\`\n${itemImage("3", "code")}\n\`\`\``;
  const view = mount(`${before}\n${itemImage("2", "mine")}\n${after}`);
  await find(view, "mine");
  // bb draws what is not Captain's, as it does on every other page.
  const others = view.slot.getAllByAltText("x");
  expect(others).toHaveLength(2);
  for (const image of others) expect(image.closest("[data-captain-image]")).toBeNull();
  expect(view.slot.container.textContent).toContain("![code](");
  expect(view.slot.container.querySelectorAll("[data-captain-image]")).toHaveLength(1);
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

test.each([
  ["an update", { notes: [NOTE] }, NOTE.key],
  ["a question", { asks: [{ ...A.makeAsk(), detail: NOTE.detail }] }, "ask:a1"],
] as const)("%s shows its images at reading size as soon as it is open", async (_, queue, key) => {
  const { slot } = A.renderCaptainBanner(banner, { ...(queue as object), rpc: A.imageRpc });
  await A.ui.findId(slot, "captain-needs-you");
  if (A.ui.openKey() !== key) A.ui.toggleRow(key);
  const frame = (await slot.findByAltText("one")).closest<HTMLElement>("[data-captain-image]")!;
  expect(frame.style.maxHeight).toContain("--captain-image-max");
  // The banner says how tall that is; without it an image takes the size meant for a page.
  expect(frame.closest("[class*='--captain-image-max:']")).not.toBeNull();
});

test("a closed plan ends before its first image and says how many come", async () => {
  const detail = `# Plan\n\n${itemImage("1", "one")}\n\nSteps\n\n${itemImage("2", "two")}`;
  const { slot } = A.renderCaptainBanner(banner, {
    asks: [{ ...A.makeAsk(), askKind: "plan", options: [], detail }],
    rpc: A.imageRpc,
    // Read plan opens it here.
    sidePanel: false,
  });
  expect(await slot.findByText("The plan goes on with 2 images")).toBeTruthy();
  const reserves = () =>
    [...document.querySelectorAll("[data-plan-reserve] [data-text]")].map((node) =>
      node.getAttribute("data-text"),
    );
  expect(reserves()).toEqual(["Plan"]);
  expect(slot.queryByAltText("one")).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Read plan" }));
  expect(await slot.findByAltText("two")).toBeTruthy();
  expect(slot.queryByText(/goes on with/u)).toBeNull();
  // The stand-ins hold the height of the text, as each image holds its own.
  expect(reserves()).toEqual(["Plan", "Steps"]);
});

test("a closed plan that starts with an image shows no empty box", async () => {
  const { slot } = A.renderCaptainBanner(banner, {
    asks: [
      { ...A.makeAsk(), askKind: "plan", options: [], detail: `${itemImage("1", "one")}\n\nSteps` },
    ],
    rpc: A.imageRpc,
    sidePanel: false,
  });
  expect(await slot.findByText("The plan goes on with 1 image")).toBeTruthy();
  expect(slot.container.querySelector("[data-captain-text]")).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Read plan" }));
  expect(await slot.findByAltText("one")).toBeTruthy();
});

test("a related note shows its images in its own text", async () => {
  const { slot } = A.renderCaptainBanner(banner, {
    asks: [{ ...A.makeAsk(), task: "BBP-12" }],
    notes: [{ ...NOTE, noteKind: "blocker", expiresAt: null }],
    rpc: A.imageRpc,
  });
  fireEvent.click(await slot.findByText(/related note/u));
  const img = await slot.findByAltText("one");
  expect(img.closest("[data-captain-images]")).toBe(
    (await slot.findByAltText("two")).closest("[data-captain-images]"),
  );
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
  const [before, after] = await slot.findAllByTestId("bb-markdown");
  A.ui.follows(before!, slot.getByAltText("one"));
  A.ui.follows(slot.getByAltText("one"), after!);
});

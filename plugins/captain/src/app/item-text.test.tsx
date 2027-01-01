// @vitest-environment jsdom
import type { ExperimentalImageLightboxProps } from "@get-bb/plugin-sdk/app";
import { act, fireEvent, waitFor } from "@testing-library/react";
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

const { itemImage } = A;
const { banner } = await A.loadCaptainSlots();
const { forgetImages } = await import("./item-text.tsx");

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
/** The image is on the page, and nothing was reported, as nothing was wrong. */
const loaded = async (view: View, name = "one") => {
  await view.slot.findByRole("button", { name: `Open image: ${name}` });
  expect(view.results()).toEqual([]);
};
const find = ({ slot }: View, name = "one") => slot.findByAltText(name);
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

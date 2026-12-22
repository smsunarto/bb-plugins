// @vitest-environment jsdom
import { act, fireEvent, waitFor } from "@testing-library/react";
import { experimental_PluginRpcCallError as PluginRpcCallError } from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN } = A;
const { banner } = await A.loadCaptainSlots();
const { clearPreviewCache } = await import("./report-preview.tsx");

const PNG = Uint8Array.from(atob(A.previewImage.base64), (c) => c.charCodeAt(0));
const EVIDENCE = "/api/v1/plugins/captain/http/evidence?captainId=c&token=t&id=";
const image = { ...A.previewImage, size: PNG.length, base64: null };
const ref = (id: string) => ({ token: "t", id });

/** bb Connect's response to an image: a stream with no Content-Length. */
const streamed = (bytes = PNG, headers: Record<string, string> = {}, step = 20) =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (let at = 0; at < bytes.length; at += step)
          controller.enqueue(bytes.slice(at, at + step));
        controller.close();
      },
    }),
    { headers: { "Content-Type": "image/png", ...headers } },
  );

let online = true;
beforeEach(() => {
  online = true;
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
});
afterEach(() => {
  A.cleanupBannerTest();
  clearPreviewCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function mount(fetchImage: typeof fetch, ids = ["one"], rpc: object = {}) {
  const local = vi.spyOn(globalThis, "fetch").mockImplementation(fetchImage);
  const reportPreview = ({ id }: { id: string }) => ({ ...image, url: EVIDENCE + id });
  const view = A.renderCaptainBanner(banner, {
    notes: [A.makeNote({ id: "n1", noteKind: "result", text: "Done", evidence: ids.map(ref) })],
    rpc: { ...A.previewRpc, reportPreview, ...rpc },
  });
  return { ...view, local, results: () => view.inputsOf("reportPreviewResult") };
}
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const loaded = (id = "one") => ({ captainId: CAPTAIN, ...ref(id), loaded: true });
const failure = (reason: string, id = "one") => ({
  captainId: CAPTAIN,
  ...ref(id),
  loaded: false,
  reason,
});

test.each([
  ["without a Content-Length, as bb Connect sends it", {}],
  ["with a compressed response's Content-Length", { "Content-Length": "41" }],
  ["with a rewritten Content-Type", { "Content-Type": "image/png; charset=binary" }],
])("a valid image loads %s", async (_, headers) => {
  const { slot, results } = mount(async () => streamed(PNG, headers as Record<string, string>));
  const img = await slot.findByAltText("Report evidence 1 of 1");
  expect(img.getAttribute("src")).toBe("data:image/png;base64," + A.previewImage.base64);
  fireEvent.load(img);
  await waitFor(() => expect(results()).toEqual([loaded()]));
});

test("a longer body than declared stops at the cap, whatever its headers say", async () => {
  const sent = vi.fn();
  const cancelled = vi.fn();
  const endless = () =>
    new Response(
      new ReadableStream(
        {
          pull(controller) {
            sent();
            controller.enqueue(new Uint8Array(PNG.length));
          },
          cancel: cancelled,
        },
        { highWaterMark: 0 },
      ),
      { headers: { "Content-Type": "image/png", "Content-Length": String(PNG.length) } },
    );
  const { slot, results, local } = mount(async (_, init) => {
    const response = endless();
    init!.signal!.addEventListener("abort", () => void response.body!.cancel().catch(() => {}));
    return response;
  });
  await slot.findByText("Retry");
  expect(results()).toEqual([failure("wrong size")]);
  expect(sent).toHaveBeenCalledTimes(2);
  expect(local).toHaveBeenCalledTimes(1);
  expect(local.mock.calls[0]![1]!.signal!.aborted).toBe(true);
});

test.each([
  [
    "HTML of the declared size",
    async () => streamed(new Uint8Array(PNG.length).fill(60)),
    "not an image",
  ],
  ["a refused request", async () => new Response("no", { status: 401 }), "HTTP 401"],
])("%s is rejected with its reason and one try", async (_, reply, reason) => {
  const { slot, results, local } = mount(reply);
  await slot.findByText("Retry");
  expect(slot.queryByAltText(/^Report evidence/u)).toBeNull();
  expect(results()).toEqual([failure(reason)]);
  expect(local).toHaveBeenCalledTimes(1);
});

test("a redirect is not followed", async () => {
  const { slot, results, local } = mount(async () =>
    Object.defineProperty(new Response(null), "type", { value: "opaqueredirect" }),
  );
  await slot.findByText("Retry");
  expect(results()).toEqual([failure("redirected")]);
  expect(local.mock.calls[0]![1]!.redirect).toBe("manual");
});

test.each([
  "https://evil.example/api/v1/plugins/captain/http/evidence?id=one",
  "//evil.example/x.png",
  "/api/v1/plugins/captain/http/other?id=one",
])("an address outside the two prefixes is never fetched: %s", async (url) => {
  const { slot, results, local } = mount(async () => streamed(), ["one"], {
    reportPreview: () => ({ ...image, url }),
  });
  await slot.findByText("Retry");
  expect(local).not.toHaveBeenCalled();
  expect(results()).toEqual([failure("unexpected address")]);
});

test("a stalled download times out three times, then says so", async () => {
  const { slot, results, local } = mount(
    (_, init) =>
      new Promise((_resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
      }),
  );
  await waitFor(() => expect(local).toHaveBeenCalledTimes(1));
  await advance(15_000);
  // The first failure shows a tile, so one slow image cannot hide the others.
  expect(slot.getByText("Retry").closest("button")!.disabled).toBe(true);
  await advance(1000 + 15_000 + 4000 + 15_000 + 1000);
  await waitFor(() => expect(results()).toEqual([failure("timeout")]));
  await advance(60_000);
  expect(local).toHaveBeenCalledTimes(3);
  expect(slot.getByText("Retry").closest("button")!.disabled).toBe(false);
});

test("a slow download that keeps moving does not time out", async () => {
  const { slot, results, local } = mount(async () => {
    let at = 0;
    return new Response(
      new ReadableStream({
        async pull(controller) {
          await new Promise((resolve) => setTimeout(resolve, 10_000));
          controller.enqueue(PNG.slice(at, (at += 20)));
          if (at >= PNG.length) controller.close();
        },
      }),
    );
  });
  await waitFor(() => expect(local).toHaveBeenCalledTimes(1));
  for (let i = 0; i < 6; i++) await advance(10_000);
  fireEvent.load(await slot.findByAltText("Report evidence 1 of 1"));
  await waitFor(() => expect(results()).toEqual([loaded()]));
  expect(local).toHaveBeenCalledTimes(1);
});

test.each([
  ["a lost connection", async () => Promise.reject(new TypeError("Failed to fetch"))],
  ["a gateway error", async () => new Response(null, { status: 502 })],
  ["a cut-off body", async () => streamed(PNG.slice(0, 30))],
])("%s that passes loads by itself and saves nothing", async (_, broken) => {
  let up = false;
  const { slot, results, local } = mount(async () => (up ? streamed() : broken()));
  await waitFor(() => expect(local).toHaveBeenCalledTimes(1));
  await advance(1000);
  await waitFor(() => expect(local).toHaveBeenCalledTimes(2));
  up = true;
  await advance(4000);
  fireEvent.load(await slot.findByAltText("Report evidence 1 of 1"));
  await waitFor(() => expect(results()).toEqual([loaded()]));
  await advance(60_000);
  expect(local).toHaveBeenCalledTimes(3);
});

test("time offline costs no try, and the image loads once the browser is back", async () => {
  online = false;
  const { slot, results, local } = mount(async () =>
    online ? streamed() : Promise.reject(new TypeError("Failed to fetch")),
  );
  await waitFor(() => expect(local).toHaveBeenCalledTimes(1));
  await advance(600_000);
  expect(local).toHaveBeenCalledTimes(1);
  expect(results()).toEqual([]);
  online = true;
  act(() => void window.dispatchEvent(new Event("online")));
  fireEvent.load(await slot.findByAltText("Report evidence 1 of 1"));
  await waitFor(() => expect(results()).toEqual([loaded()]));
});

test.each([
  ["mid-download", 0],
  ["between tries", 500],
  ["after the last try", 5500],
])("leaving the page %s saves nothing", async (_, ms) => {
  const { slot, results, local } = mount((_url, init) =>
    ms === 0
      ? new Promise((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
        })
      : Promise.reject(new TypeError("Failed to fetch")),
  );
  await waitFor(() => expect(local).toHaveBeenCalledTimes(1));
  await advance(ms);
  const tries = local.mock.calls.length;
  slot.unmount();
  await advance(120_000);
  expect(results()).toEqual([]);
  expect(local).toHaveBeenCalledTimes(tries);
});

test("a server that is briefly out of reach is asked again, and never blamed on the image", async () => {
  let down = 1;
  const reportPreview = vi.fn(({ id }: { id: string }) => {
    if (down-- > 0) throw new PluginRpcCallError({ code: "transport_error", message: "offline" });
    return { ...image, url: EVIDENCE + id };
  });
  const first = mount(async () => streamed(), ["one"], { reportPreview });
  await waitFor(() => expect(reportPreview).toHaveBeenCalledTimes(1));
  await advance(1000);
  fireEvent.load(await first.slot.findByAltText("Report evidence 1 of 1"));
  await waitFor(() => expect(first.results()).toEqual([loaded()]));
  first.slot.unmount();
  clearPreviewCache();

  down = Infinity;
  reportPreview.mockClear();
  const second = mount(async () => streamed(), ["one"], { reportPreview });
  await waitFor(() => expect(reportPreview).toHaveBeenCalledTimes(1));
  await advance(60_000);
  await second.slot.findByText("Retry");
  expect(reportPreview).toHaveBeenCalledTimes(3);
  expect(second.results()).toEqual([]);
});

test("one broken image keeps its own reason and a working Retry", async () => {
  let fixed = false;
  const { slot, results } = mount(
    async (url) =>
      String(url).endsWith("two") && !fixed ? new Response(null, { status: 404 }) : streamed(),
    ["one", "two"],
  );
  fireEvent.load(await slot.findByAltText("Report evidence 1 of 2"));
  await waitFor(() => expect(results()).toHaveLength(2));
  expect(results()).toEqual(expect.arrayContaining([loaded("one"), failure("HTTP 404", "two")]));
  fixed = true;
  fireEvent.click(slot.getByLabelText("Retry evidence 2 of 2"));
  fireEvent.load(await slot.findByAltText("Report evidence 2 of 2"));
  await waitFor(() => expect(results().at(-1)).toEqual(loaded("two")));
});

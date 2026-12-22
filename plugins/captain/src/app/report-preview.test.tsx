// @vitest-environment jsdom
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { experimental_PluginRpcCallError as PluginRpcCallError } from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { PREVIEW_LIMIT } from "../contract/preview.ts";
import type { FileChip } from "../contract/queue.ts";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN } = A;
const { banner } = await A.loadCaptainSlots();
const { clearPreviewCache, ReportPreview } = await import("./report-preview.tsx");
const { SurfaceLive } = await import("./elapsed.tsx");

const EVIDENCE = "/api/v1/plugins/captain/http/evidence?captainId=c&token=t&id=";
const image = (id: string) => ({ ...A.previewImage, url: EVIDENCE + id });
const log = { fileName: "log.txt", mime: "text/plain", size: 9 };
const file = { ...log, kind: "file", url: EVIDENCE + "log", reason: "not-image" };
const ref = (id: string) => ({ token: "t", id });
type Id = { id: string };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
});
afterEach(() => {
  A.cleanupBannerTest();
  clearPreviewCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const lost = () => Promise.reject(new TypeError("Failed to fetch"));
const answers = (status: number, type = "image/png") => {
  return async () => new Response(null, { status, headers: { "Content-Type": type } });
};
const refused = (
  code: "transport_error" | "plugin_not_running" | "handler_error",
  status?: number,
) => new PluginRpcCallError({ code, message: "away", ...(status && { status }) });
const never = () => new Promise<never>(() => {});

/** One note per list of files, each showing them. */
function mount(
  lists: (string | { id?: string; chip: FileChip })[][],
  {
    check = answers(200) as () => Promise<Response>,
    reportPreview = (({ id }) => image(id)) as (i: Id) => unknown,
    unchecked = false,
  } = {},
) {
  const status = vi.spyOn(globalThis, "fetch").mockImplementation(check);
  const [first, second] = lists.map((ids, i) => ({
    ...A.makeNote({
      id: "n" + (i + 1),
      noteKind: "result",
      text: "Done " + i,
      task: "BBP-12",
    }),
    evidence: ids.map((id) => ref(typeof id === "string" ? id : (id.id ?? "log"))),
    evidenceChips: ids.map((id) => (typeof id === "string" ? null : id.chip)),
  }));
  const view = A.renderCaptainBanner(banner, {
    asks: second ? [{ ...A.makeAsk(), task: "BBP-12" }] : [],
    notes: second ? [first!, second] : [first!],
    rpc: { ...A.previewRpc, reportPreview },
    unchecked,
  });
  return { ...view, status, results: () => view.inputsOf("reportPreviewResult") };
}
type View = ReturnType<typeof mount>;
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const comeOnline = () => act(async () => void window.dispatchEvent(new Event("online")));
const result = (id: string, reason?: string) => ({
  captainId: CAPTAIN,
  ...ref(id),
  loaded: !reason,
  ...(reason && { reason }),
});
const saved = (view: View, ...expected: unknown[]) =>
  waitFor(() => expect(view.results()).toEqual(expected));
const find = ({ slot }: View, name = "1 of 1") => slot.findByAltText("Report evidence " + name);
const tile = ({ slot }: View, name = "1 of 1") => slot.getByLabelText("Open evidence " + name);
/** Fails the image and every retry it makes by itself, up to `times`. */
async function failImage(view: View, name = "1 of 1", times = 3) {
  for (let i = 0; i < times; i++) {
    fireEvent.error(await find(view, name));
    if (i < times - 1) await advance(4000);
  }
}

test("a tile shows the server's own image address, whatever headers it is sent with", async () => {
  const view = mount([["one"]]);
  const img = await find(view);
  expect(img.getAttribute("src")).toBe(EVIDENCE + "one");
  fireEvent.load(img);
  await saved(view, result("one"));
  expect(tile(view).hasAttribute("disabled")).toBe(false);
  expect(view.status).not.toHaveBeenCalled();
});

test.each<[string, (id: string) => unknown, boolean]>([
  ["an image that never arrives", image, false],
  ["a preview call that never answers", never, false],
  ["an image that fails", image, true],
])("the last of twelve files shows at once beside eleven with %s", async (_, slow, fails) => {
  const ids = Array.from({ length: 12 }, (_, i) => "file" + i);
  const view = mount([ids], {
    reportPreview: ({ id }) => (id === "file11" ? image(id) : slow(id)),
  });
  const last = await find(view, "12 of 12");
  if (fails)
    for (const img of view.slot.getAllByAltText(/^Report evidence/u))
      if (img !== last) fireEvent.error(img);
  fireEvent.load(last);
  expect(tile(view, "12 of 12").hasAttribute("disabled")).toBe(false);
  expect(view.inputsOf("reportPreview")).toHaveLength(12);
});

test("a loading tile is a still, empty box of the final size, and a tap does nothing", async () => {
  const view = mount([["one"]]);
  const img = await find(view);
  const box = tile(view);
  const frame = () => box.className;
  const loading = frame();
  expect(loading).toMatch(/\bsize-16\b/u);
  expect(loading).toMatch(/\bborder\b/u);
  expect(box.textContent).toBe("");
  expect(box.outerHTML).not.toMatch(/animate|skeleton/iu);
  expect(img.className).toContain("invisible");
  fireEvent.click(box);
  await advance(120_000);
  expect(await find(view)).toBe(img);
  expect(view.slot.queryByRole("dialog")).toBeNull();
  expect(view.slot.queryByText("Retry")).toBeNull();
  expect(view.inputsOf("reportPreview")).toHaveLength(1);
  // It loads into the same box.
  fireEvent.load(img);
  expect(tile(view)).toBe(box);
  expect(frame()).toBe(loading);
  expect(img.className).not.toContain("invisible");
});

test("a slow image is one request, however long it takes", async () => {
  const view = mount([["one"]]);
  const img = await find(view);
  await advance(10 * 60_000);
  await comeOnline();
  expect(await find(view)).toBe(img);
  fireEvent.load(img);
  await saved(view, result("one"));
  expect(view.inputsOf("reportPreview")).toHaveLength(1);
  expect(view.status).not.toHaveBeenCalled();
});

test("files keep their own row, and late arrivals move no other tile", async () => {
  const late = A.deferred<void>();
  const view = mount([["one", { chip: log }, "surprise", "two"]], {
    reportPreview: async ({ id }) => {
      if (id === "one") return image(id);
      if (id === "log") return never();
      await late.promise;
      return id === "surprise" ? { ...file, fileName: "surprise.txt" } : image(id);
    },
  });
  fireEvent.load(await find(view, "1 of 4"));
  // The known file shows before its preview call answers.
  const chips = view.slot.getByText("log.txt").parentElement!.parentElement!;
  const row = tile(view, "1 of 4").parentElement!;
  expect(chips).not.toBe(row);
  const before = [...row.children];
  expect(before).toHaveLength(3);
  late.resolve();
  await view.slot.findByText("surprise.txt");
  // The unexpected file joins the other file and leaves its space empty.
  expect(row.children).toHaveLength(3);
  expect([row.children[0], row.children[2]]).toEqual([before[0], before[2]]);
  expect(row.children[1]!.className).toContain("size-16 shrink-0");
  expect(row.children[1]!.textContent).toBe("");
  expect([...chips.children].map((chip) => chip.textContent)).toEqual([
    "log.txtTXT · 1 KB",
    "surprise.txtTXT · 1 KB",
  ]);
});

test("a chip links its file once known, and offers Retry when the server cannot say", async () => {
  let up = false;
  const view = mount([[{ chip: log }]], {
    reportPreview: () => {
      if (!up) throw new Error("Refused");
      return file;
    },
  });
  await failFor(view, 6);
  const chip = view.slot.getByText("Retry").closest("button")!;
  expect(chip.textContent).toBe("log.txtRetry");
  up = true;
  fireEvent.click(chip);
  await waitFor(() =>
    expect(view.slot.getByText("log.txt").closest("a")?.getAttribute("href")).toBe(file.url),
  );
  expect(view.results()).toEqual([]);
});

test("a failed image tries again by itself and saves nothing when a try works", async () => {
  const view = mount([["one"]]);
  await failImage(view, "1 of 1", 2);
  await advance(4000);
  expect(view.slot.queryByText("Retry")).toBeNull();
  fireEvent.load(await find(view));
  await saved(view, result("one"));
  await advance(60_000);
  expect(view.inputsOf("reportPreview")).toHaveLength(3);
  expect(view.status).not.toHaveBeenCalled();
});

test("an image the server refuses is saved once with its status, only after every try", async () => {
  const view = mount([["one"]], { check: answers(404) });
  await failImage(view, "1 of 1", 2);
  expect(view.results()).toEqual([]);
  expect(view.status).not.toHaveBeenCalled();
  await advance(4000);
  fireEvent.error(await find(view));
  const retry = await view.slot.findByLabelText("Retry evidence 1 of 1");
  expect(view.results()).toEqual([result("one", "HTTP 404")]);
  expect(view.status).toHaveBeenCalledTimes(1);
  expect(retry.className).not.toMatch(/(^| )opacity-(?!0)\d|muted-foreground/u);
  await advance(10 * 60_000);
  expect(view.inputsOf("reportPreview")).toHaveLength(3);
  fireEvent.click(retry);
  fireEvent.load(await find(view));
  await saved(view, result("one", "HTTP 404"), result("one"));
});

test("an image that arrives but does not decode says so", async () => {
  const view = mount([["one"]]);
  await failImage(view, "1 of 1", 4);
  await view.slot.findByText("Retry");
  expect(view.results()).toEqual([result("one", "decode failed")]);
});

test("an outage that ends as the last try fails saves nothing", async () => {
  const view = mount([["one"]]);
  await failImage(view);
  fireEvent.load(await waitFor(() => find(view)));
  await saved(view, result("one"));
});

/** Lets time pass while every image the page puts up fails. */
async function failFor(view: View, seconds: number) {
  for (let i = 0; i < seconds; i++) {
    const img = view.slot.queryByRole("img");
    if (img) fireEvent.error(img);
    await advance(1000);
  }
}
const lostCall = () => {
  throw refused("transport_error");
};
test.each<[string, () => unknown, () => Promise<Response>]>([
  ["the call finds no server", lostCall, lost],
  [
    "a reload cuts the call off",
    () => {
      throw refused("handler_error", 500);
    },
    answers(500, "application/json"),
  ],
  [
    "the plugin is not running",
    () => {
      throw refused("plugin_not_running");
    },
    lost,
  ],
  [
    "the call fails for no known reason",
    () => {
      throw new Error("Refused");
    },
    lost,
  ],
  [
    "the plugin is restarting",
    () => {
      throw refused("plugin_not_running", 503);
    },
    answers(503, "application/json"),
  ],
  [
    "the sign-in answers the call",
    () => {
      throw refused("handler_error", 401);
    },
    answers(401, "text/html"),
  ],
  ["the image finds no server", () => image("one"), lost],
  ["a reload cuts the image off", () => image("one"), answers(500, "application/json")],
  ["a proxy answers 502", () => image("one"), answers(502)],
  ["a proxy answers 503", () => image("one"), answers(503)],
  ["a proxy answers 504", () => image("one"), answers(504)],
])("while %s, a file keeps trying slowly and loads once it can", async (_, call, check) => {
  let up = false;
  const view = mount([["one"]], {
    check: () => (up ? answers(200)() : check()),
    reportPreview: ({ id }) => (up ? image(id) : call()),
  });
  await failFor(view, 10);
  await view.slot.findByText("Retry");
  const asked = view.inputsOf("reportPreview").length;
  await failFor(view, 10 * 60);
  const tries = view.inputsOf("reportPreview").length - asked;
  expect(tries).toBeGreaterThan(20);
  expect(tries).toBeLessThanOrEqual(40);
  expect(view.results()).toEqual([]);
  // The browser never says it was offline.
  up = true;
  for (let i = 0; i < 16; i++) await advance(1000);
  fireEvent.load(view.slot.getByRole("img"));
  await saved(view, result("one"));
  expect(view.slot.queryByText("Retry")).toBeNull();
});

test.each<[string, boolean]>([
  ["the preview call", true],
  ["the status check", false],
])("coming online during %s starts over at once", async (_, call) => {
  const doomed = A.deferred<never>();
  let up = false;
  let calls = 0;
  const view = mount([["one"]], {
    check: () => (up ? answers(200)() : doomed.promise),
    reportPreview: ({ id }) => {
      if (up || !call) return image(id);
      return ++calls < 3 ? lostCall() : doomed.promise;
    },
  });
  if (call) {
    await waitFor(() => expect(calls).toBe(1));
    await advance(1000);
    await advance(4000);
    expect(calls).toBe(3);
  } else {
    await failImage(view);
    await waitFor(() => expect(view.status).toHaveBeenCalledTimes(1));
  }
  up = true;
  await comeOnline();
  const img = await find(view);
  // The old request fails after the new one began, and changes nothing.
  await act(async () => doomed.reject(refused("transport_error")));
  expect(await find(view)).toBe(img);
  fireEvent.load(img);
  await saved(view, result("one"));
});

test.each([
  ["the first call", false],
  ["the first call after Retry", true],
])("coming online while %s hangs starts over", async (_, tapped) => {
  let mode: "fails" | "hangs" | "works" = tapped ? "fails" : "hangs";
  const view = mount([["one"]], {
    reportPreview: ({ id }) =>
      mode === "works" ? image(id) : mode === "hangs" ? never() : lostCall(),
  });
  if (tapped) {
    await failFor(view, 6);
    mode = "hangs";
    fireEvent.click(view.slot.getByText("Retry"));
  }
  const asked = tapped ? 4 : 1;
  await waitFor(() => expect(view.inputsOf("reportPreview")).toHaveLength(asked));
  mode = "works";
  await comeOnline();
  fireEvent.load(await find(view));
  await saved(view, result("one"));
  expect(view.inputsOf("reportPreview")).toHaveLength(asked + 1);
});

/** Whether the browser says the page is on screen. */
const showPage = (state: "visible" | "hidden") =>
  act(async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  });

test("a hidden page stops trying, and tries at once when it shows again", async () => {
  let up = false;
  const view = mount([["one"]], { reportPreview: ({ id }) => (up ? image(id) : lostCall()) });
  await failFor(view, 10);
  await showPage("hidden");
  const asked = view.inputsOf("reportPreview").length;
  await advance(60 * 60_000);
  expect(view.inputsOf("reportPreview")).toHaveLength(asked);
  up = true;
  await showPage("visible");
  fireEvent.load(await find(view));
  await saved(view, result("one"));
  expect(view.inputsOf("reportPreview")).toHaveLength(asked + 1);
});

test("a surface that hides, such as the Overview tab, stops its files trying", async () => {
  let up = false;
  function Surface() {
    const [live, setLive] = useState(true);
    return (
      <SurfaceLive value={live}>
        <button type="button" onClick={() => setLive(!live)}>
          Switch tab
        </button>
        <ReportPreview captainId={CAPTAIN} files={{ evidence: [ref("one")] }} />
      </SurfaceLive>
    );
  }
  const slot = A.renderCaptainSlot({ component: Surface } as never, {} as never, {
    rpc: {
      ...A.previewRpc,
      reportPreview: ({ id }: Id) => (up ? image(id) : lostCall()),
    } as never,
  });
  const asked = () => A.ui.inputsOf(slot, "reportPreview").length;
  for (let i = 0; i < 10; i++) await advance(1000);
  const before = asked();
  expect(before).toBeGreaterThanOrEqual(3);
  fireEvent.click(slot.getByText("Switch tab"));
  await advance(60 * 60_000);
  expect(asked()).toBe(before);
  up = true;
  fireEvent.click(slot.getByText("Switch tab"));
  fireEvent.load(await slot.findByAltText("Report evidence 1 of 1"));
  expect(asked()).toBe(before + 1);
});

test.each<[string, () => Promise<Response>]>([
  [
    "a sign-in redirect",
    // What a browser returns for a redirect it was told not to follow.
    async () =>
      ({ type: "opaqueredirect", status: 0, headers: new Headers(), body: null }) as Response,
  ],
  ["an HTML page", answers(200, "text/html; charset=utf-8")],
  ["an HTML page in capitals", answers(200, "TEXT/HTML; charset=utf-8")],
  ["the sign-in page", answers(401, "text/html; charset=utf-8")],
  ["the sign-in error", answers(401, "application/json")],
])("%s in place of an image is not saved as the image's failure", async (_, check) => {
  const view = mount([["one"]], { check });
  await find(view);
  await failFor(view, 60);
  expect(view.slot.getByText("Retry")).toBeTruthy();
  expect(view.status.mock.calls.length).toBeGreaterThan(2);
  expect(view.results()).toEqual([]);
  for (const [, init] of view.status.mock.calls) expect(init?.redirect).toBe("manual");
});

/** The buttons of two places that show the same file. */
async function twoPlaces(view: View) {
  fireEvent.click(await view.slot.findByText(/related note/u));
  await waitFor(() => expect(view.slot.getAllByAltText("Report evidence 1 of 1")).toHaveLength(2));
  return view.slot
    .getAllByLabelText("Open evidence 1 of 1")
    .map((button) => within(button.parentElement!));
}

test("an image stays visible when the same file fails in another place", async () => {
  const view = mount([["one"], ["one"]], { check: answers(404) });
  const [a, b] = await twoPlaces(view);
  const shown = a!.getByRole("img");
  fireEvent.load(shown);
  for (let i = 0; i < 3; i++) {
    fireEvent.error(await b!.findByRole("img"));
    if (i < 2) await advance(4000);
  }
  await b!.findByText("Retry");
  // Opening it renders the place again.
  fireEvent.click(a!.getByRole("button"));
  expect(a!.getByRole("img")).toBe(shown);
  expect(shown.className).not.toContain("invisible");
});

test("an image shown before paints at once, and still clears a failure saved since", async () => {
  const first = mount([["one"]]);
  fireEvent.load(await find(first));
  first.slot.unmount();
  const again = mount([["one"]]);
  const img = await find(again);
  expect(img.className).not.toContain("invisible");
  fireEvent.load(img);
  await saved(again, result("one"));
  expect(again.inputsOf("reportPreview")).toEqual([]);
});

test("a file listed as a chip shows as one, whatever it was earlier", async () => {
  const gone = { fileName: "proof.png", mime: "image/png", size: null };
  const first = mount([["one"]]);
  fireEvent.load(await find(first));
  first.slot.unmount();
  // Its image is gone from the server.
  const second = mount([[{ id: "one", chip: gone }]], {
    reportPreview: () => ({ ...gone, kind: "file", url: null, reason: "unavailable" }),
  });
  const title = () => second.slot.getByText("proof.png").parentElement!.title;
  await waitFor(() => expect(title()).toContain("Unavailable locally"));
  expect(second.slot.getByText("proof.png").closest("a")).toBeNull();
  second.slot.unmount();
  // The image is back.
  const third = mount([["one"]]);
  expect(third.slot.queryByText("proof.png")).toBeNull();
  fireEvent.load(await find(third));
  expect(tile(third).hasAttribute("disabled")).toBe(false);
});

test("Retry looks the same on a tile and on a chip, and the tile keeps its frame", async () => {
  const view = mount([["one", { chip: log }]], {
    check: answers(404),
    reportPreview: ({ id }) => {
      if (id === "log") throw new Error("Refused");
      return image(id);
    },
  });
  await find(view, "1 of 2");
  const frame = tile(view, "1 of 2").className;
  await failImage(view, "1 of 2");
  const button = await view.slot.findByLabelText("Retry evidence 1 of 2");
  const parts = (text: string) => text.split(" ").filter((c) => !/bg-|hover:/u.test(c));
  expect(parts(button.className)).toEqual(parts(frame));
  const labels = view.slot.getAllByText("Retry");
  expect(labels).toHaveLength(2);
  for (const label of labels) {
    expect(label.className).toContain("text-warning-text");
    expect(label.className).not.toContain("text-muted-foreground");
    // Amber is under 4.5:1 on a fill in bb's light theme.
    expect(label.closest("button")!.className).not.toContain("bg-");
  }
});

test("a retry in one place works whatever another place shows for the same file", async () => {
  const view = mount([["one"], ["one"]], { check: answers(404) });
  const [a, b] = await twoPlaces(view);
  for (let i = 0; i < 3; i++) {
    fireEvent.error(await a!.findByRole("img"));
    if (i < 2) await advance(4000);
  }
  const retry = await a!.findByText("Retry");
  // The other place is still loading. It neither blocks this retry nor is restarted by it.
  const waiting = b!.getByRole("img");
  fireEvent.click(retry);
  fireEvent.load(await a!.findByRole("img"));
  expect(a!.getByRole("button").hasAttribute("disabled")).toBe(false);
  expect(b!.getByRole("img")).toBe(waiting);
  expect(b!.getByRole("button").hasAttribute("disabled")).toBe(true);
  fireEvent.load(waiting);
  expect(b!.getByRole("button").hasAttribute("disabled")).toBe(false);
  await saved(view, result("one", "HTTP 404"), result("one"), result("one"));
});

test.each<[string, (view: View) => Promise<unknown>]>([
  ["while the preview call is out", async () => {}],
  ["while the image loads", (view) => find(view)],
  ["between tries", (view) => failImage(view, "1 of 1", 1)],
  ["while the status is checked", (view) => failImage(view)],
])("leaving %s leaves no timer, listener or saved error", async (_, reach) => {
  const late = A.deferred<Response>();
  const preview = A.deferred<unknown>();
  const early = _ === "while the preview call is out";
  const loading = _ === "while the image loads";
  const added = vi.spyOn(window, "addEventListener");
  const view = mount([["one"]], {
    check: () => late.promise,
    reportPreview: ({ id }) => (early ? preview.promise : image(id)),
  });
  await waitFor(() => expect(view.inputsOf("reportPreview")).toHaveLength(1));
  await reach(view);
  const online = added.mock.calls.filter(([type]) => type === "online");
  const listening = online.filter(
    ([, , options]) => !(options as { signal: AbortSignal }).signal.aborted,
  );
  expect(listening).toHaveLength(loading ? 0 : 1);
  const asked = view.inputsOf("reportPreview").length;
  view.slot.unmount();
  expect(online.every(([, , options]) => (options as { signal: AbortSignal }).signal.aborted)).toBe(
    true,
  );
  late.resolve(new Response(null, { status: 404 }));
  preview.resolve(image("one"));
  await comeOnline();
  await advance(120_000);
  expect(view.results()).toEqual([]);
  expect(view.inputsOf("reportPreview")).toHaveLength(asked);
});

test("the lightbox shows the image already displayed, without asking again", async () => {
  const view = mount([["one"]]);
  const img = await find(view);
  fireEvent.load(img);
  fireEvent.click(tile(view));
  const [small, large, ...rest] = view.slot.getAllByAltText("Report evidence 1 of 1");
  expect(small).toBe(img);
  expect(large!.getAttribute("src")).toBe(img.getAttribute("src"));
  expect(rest).toEqual([]);
  expect(view.inputsOf("reportPreview")).toHaveLength(1);
  expect(view.status).not.toHaveBeenCalled();
});

test.each([
  ["another site", { url: "https://evil.example/api/v1/plugins/captain/http/evidence?id=one" }],
  ["a protocol-relative address", { url: "//evil.example/x.png" }],
  ["another Captain route", { url: "/api/v1/plugins/captain/http/other?id=one" }],
])("%s is refused before any request", async (_, extra) => {
  const view = mount([["one"]], { reportPreview: () => ({ ...image("one"), ...extra }) });
  await view.slot.findByText("Retry");
  expect(view.slot.queryByRole("img")).toBeNull();
  expect(view.status).not.toHaveBeenCalled();
  await saved(view, result("one", "not allowed"));
});

test.each([
  ["over the size cap", PREVIEW_LIMIT + 1],
  ["empty", 0],
  ["of a negative size", -1],
  ["of a fractional size", 1.5],
  ["of no size", null],
  ["of a size that is not a number", "68"],
])("an image declared %s is refused before any request", async (_, size) => {
  // The server checks its reply, the client does not.
  const view = mount([["one"]], {
    reportPreview: () => ({ ...image("one"), size }),
    unchecked: true,
  });
  await view.slot.findByText("Retry");
  expect(view.slot.queryByRole("img")).toBeNull();
  expect(view.status).not.toHaveBeenCalled();
  await saved(view, result("one", "not allowed"));
});

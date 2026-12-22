// @vitest-environment jsdom
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { experimental_PluginRpcCallError as PluginRpcCallError } from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { PREVIEW_LIMIT } from "../contract/preview.ts";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN } = A;
const { banner } = await A.loadCaptainSlots();
const { clearPreviewCache } = await import("./report-preview.tsx");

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
const answers = (status: number) => async () => new Response(null, { status });
const never = () => new Promise<never>(() => {});

/** One note per list of files, each showing them. */
function mount(
  lists: (string | object)[][],
  {
    check = answers(200) as () => Promise<Response>,
    reportPreview = (({ id }) => image(id)) as (i: Id) => unknown,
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
    evidence: ids.map((id) => (typeof id === "string" ? ref(id) : { ...ref("log"), ...id })),
  }));
  const view = A.renderCaptainBanner(banner, {
    asks: second ? [{ ...A.makeAsk(), task: "BBP-12" }] : [],
    notes: second ? [first!, second] : [first!],
    rpc: { ...A.previewRpc, reportPreview },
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
  expect(row.children[1]!.className).toContain("size-16");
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
  const chip = (await view.slot.findByText("Retry")).closest("button")!;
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
  expect(retry.className).not.toMatch(/opacity-(?!0)\d|muted-foreground/u);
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

test.each([
  ["the image", false],
  ["the preview call", true],
])("a connection lost for an hour during %s saves nothing and loads once back", async (_, rpc) => {
  let up = false;
  const view = mount([["one"]], {
    check: () => (up ? answers(200)() : lost()),
    reportPreview: ({ id }) => {
      if (rpc && !up) throw new PluginRpcCallError({ code: "transport_error", message: "offline" });
      return image(id);
    },
  });
  if (rpc) {
    await waitFor(() => expect(view.inputsOf("reportPreview")).toHaveLength(1));
    await advance(1000);
    await advance(4000);
  } else await failImage(view);
  await view.slot.findByText("Retry");
  await advance(60 * 60_000);
  expect(view.inputsOf("reportPreview")).toHaveLength(3);
  expect(view.results()).toEqual([]);
  up = true;
  await comeOnline();
  fireEvent.load(await find(view));
  await saved(view, result("one"));
});

test("a retry in one place works whatever another place shows for the same file", async () => {
  const view = mount([["one"], ["one"]], { check: answers(404) });
  fireEvent.click(await view.slot.findByText(/related note/u));
  await waitFor(() => expect(view.slot.getAllByAltText("Report evidence 1 of 1")).toHaveLength(2));
  const [a, b] = view.slot
    .getAllByLabelText("Open evidence 1 of 1")
    .map((button) => within(button.parentElement!));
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
  await saved(view, result("one", "HTTP 404"), result("one"));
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
  const added = vi.spyOn(window, "addEventListener");
  const view = mount([["one"]], {
    check: () => late.promise,
    reportPreview: ({ id }) => (early ? preview.promise : image(id)),
  });
  await waitFor(() => expect(view.inputsOf("reportPreview")).toHaveLength(1));
  await reach(view);
  const online = added.mock.calls.filter(([type]) => type === "online");
  expect(online.length > 0).toBe(!early && _ !== "while the image loads");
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

test("an image declared over the size cap is refused before any request", async () => {
  const view = mount([["one"]], {
    reportPreview: () => ({ ...image("one"), size: PREVIEW_LIMIT + 1 }),
  });
  await view.slot.findByText("Retry");
  expect(view.slot.queryByRole("img")).toBeNull();
  expect(view.status).not.toHaveBeenCalled();
});

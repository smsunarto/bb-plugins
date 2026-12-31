// @vitest-environment jsdom
import { act } from "react";
import { waitFor } from "@testing-library/react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { UiRuntimeContext, type UiRuntime, type VideoUrl } from "../../block/runtime";
import { Video } from "./Video";

const plugin = vi.hoisted(() => ({ id: "genui-test", settled: () => {} }));
// The player's file on a slow server: it loads when the test says so, without a player in it.
vi.mock("/api/v1/plugins/genui-slow/http/video-player.js", async () => {
  await new Promise<void>((resolve) => (plugin.settled = resolve));
  return {};
});
vi.mock("@get-bb/plugin-sdk/app", async (original) => ({
  ...(await original<typeof import("@get-bb/plugin-sdk/app")>()),
  experimental_usePluginId: () => plugin.id,
}));
const bytes: VideoUrl = { ok: true, url: "blob:first", expiresAtMs: null, owned: true };
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let load: ReturnType<typeof vi.fn<(path: string) => Promise<VideoUrl>>>;
let runtime: UiRuntime;
const revoke = vi.fn();
const create = vi.fn();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: create });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revoke });
  create.mockReset().mockReturnValueOnce("blob:first").mockReturnValueOnce("blob:second");
  revoke.mockReset();
  load = vi.fn(async () => bytes);
  runtime = {
    setValue() {},
    async run() {},
    openFile: null,
    loadImage: null,
    holdHeight: () => () => {},
    readText: null,
    loadVideo: load,
    superseded: false,
    threadId: "thread-a",
    blockKey: null,
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  plugin.id = "genui-test";
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
/** Shows a video, as it is right after its first effects. */
async function mount(src: string) {
  await act(async () =>
    root.render(
      <UiRuntimeContext value={runtime}>
        <Video props={{ src, caption: "Demo" }} />
      </UiRuntimeContext>,
    ),
  );
}
/** Shows a video and waits until it has loaded. */
async function render(src: string) {
  await mount(src);
  await playerSettled();
}
const loading = () =>
  container.querySelector(':is(output, [role="status"])[aria-label="Loading video"]');
/** Waits until the video, or why it can't play, stands in place of the shimmer. */
const playerSettled = () => waitFor(() => expect(loading()).toBeNull(), { timeout: 10_000 });

it("keeps native controls when enhancement fails and never autoplays", async () => {
  await render("a.mp4");
  const video = container.querySelector("video")!;
  expect(video.src).toBe("blob:first");
  expect(video.controls).toBe(true);
  expect(video.autoplay).toBe(false);
  expect(video.playsInline).toBe(true);
  expect(container.textContent).toContain("Demo");
});
it("releases the previous clip and resets a decode error on source replacement", async () => {
  await render("a.mp4");
  await act(async () => container.querySelector("video")!.dispatchEvent(new Event("error")));
  expect(container.textContent).toContain("could not be loaded");
  load.mockResolvedValueOnce({ ok: true, url: "blob:second", expiresAtMs: null, owned: true });
  await render("b.mp4");
  expect(revoke).toHaveBeenCalledWith("blob:first");
  expect(container.querySelector("video")!.src).toBe("blob:second");
  act(() => root.render(null));
  expect(revoke).toHaveBeenCalledWith("blob:second");
});
it("ignores a late load after replacement", async () => {
  let finish!: (result: VideoUrl) => void;
  load.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await mount("slow.mp4");
  await render("ready.mp4");
  await act(async () => finish(bytes));
  expect(revoke).toHaveBeenCalledWith("blob:first");
  expect(container.querySelector("video")!.src).toBe("blob:first");
});
it("does not read network URLs and reports host failures", async () => {
  await render("https://example.com/a.mp4");
  expect(load).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Download remote clips");
  load.mockResolvedValueOnce({ ok: false, error: "host offline" });
  await render("a.mp4");
  expect(container.textContent).toContain("host offline");
});

const player = () => container.querySelector("video")!;
const retry = () => container.querySelector("button")!;
async function media(event: string, values: Record<string, unknown> = {}) {
  const video = player();
  for (const [key, value] of Object.entries(values))
    Object.defineProperty(video, key, { configurable: true, writable: true, value });
  await act(async () => video.dispatchEvent(new Event(event)));
}
/** Recordings on another machine, with links that expired already. */
function stream(download: (signal: AbortSignal) => Promise<Response>) {
  load.mockImplementation(async (src) => ({
    ok: true,
    url: `https://bb.test/lease/${src}`,
    expiresAtMs: Date.now() - 1,
    owned: false,
  }));
  create.mockReset().mockReturnValue("blob:copy");
  const fetched = vi.fn((_url: string, init: RequestInit) => download(init.signal!));
  vi.stubGlobal("fetch", fetched);
  return fetched;
}
const mp4 = async () => new Response("bytes", { headers: { "content-type": "video/mp4" } });

it.each([
  ["playing", { paused: false, ended: false }, 1],
  ["paused", { paused: true, ended: false }, 0],
  ["ended", { paused: false, ended: true }, 0],
])("plays a downloaded copy from the same place: %s", async (_name, state, plays) => {
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  let answer!: (response: Response) => void;
  const fetched = stream(() => new Promise((resolve) => (answer = resolve)));
  await render("a.mp4");
  await media("error", { currentTime: 23, playbackRate: 1.5, muted: true, ...state });
  // Off the page, so the player can't show its own error.
  expect(container.querySelector("video, video-player")).toBeNull();
  expect(loading()).not.toBeNull();
  expect(load).toHaveBeenCalledTimes(2);
  expect(fetched).toHaveBeenCalledExactlyOnceWith(
    "https://bb.test/lease/a.mp4",
    expect.objectContaining({ cache: "no-store" }),
  );
  await act(async () => answer(await mp4()));
  expect((create.mock.calls[0][0] as Blob).type).toBe("video/mp4");
  expect((create.mock.calls[0][0] as Blob).size).toBe(5);
  const video = player();
  expect(video.src).toBe("blob:copy");
  await media("loadedmetadata", { duration: 60 });
  expect([video.currentTime, video.playbackRate, video.muted]).toEqual([23, 1.5, true]);
  expect(play).toHaveBeenCalledTimes(plays);
});

it("downloads once, and ends in an error when the copy fails too", async () => {
  const fetched = stream(mp4);
  await render("/home/me/clips/demo.mp4");
  let failures = 0;
  while (container.querySelector("video") !== null && failures < 20) {
    failures++;
    await media("loadedmetadata", { duration: 60 });
    // Chrome says this while it is still seeking to the spot that fails.
    await media("canplay", { seeking: true });
    await media("error", { currentTime: 23 });
  }
  expect([failures, load.mock.calls.length, fetched.mock.calls.length]).toEqual([2, 2, 1]);
  // It can be 100 MB, so it goes at once.
  expect(revoke).toHaveBeenCalledWith("blob:copy");
  const error = container.querySelector("[title]")!;
  expect(error.textContent).toContain("Couldn't play demo.mp4: the file could not be loaded.");
  expect(error.getAttribute("title")).toBe("/home/me/clips/demo.mp4");
});

it.each([
  ["bb answered 502", async () => new Response("", { status: 502 })],
  ["Failed to fetch", () => Promise.reject(new TypeError("Failed to fetch"))],
  [
    "it is over 100 MB",
    async () => {
      // It never ends, and has no Content-Length.
      const chunk = new Uint8Array(30 * 1024 * 1024);
      return new Response(new ReadableStream({ pull: (body) => body.enqueue(chunk) }));
    },
  ],
])("shows why the download failed, and Retry works: %s", async (why, download) => {
  stream(download);
  await render("a.mp4");
  await media("error");
  await vi.waitFor(() => expect(retry()).not.toBeNull());
  expect(container.textContent).toContain(why);
  expect(create).not.toHaveBeenCalled();
  // Retry streams the link again before it downloads anything.
  const fetched = stream(mp4);
  await act(async () => retry().click());
  await playerSettled();
  expect(player().src).toBe("https://bb.test/lease/a.mp4");
  expect(fetched).not.toHaveBeenCalled();
  await media("error");
  expect(player().src).toBe("blob:copy");
});

it.each([
  ["unmount", () => act(async () => root.render(null))],
  ["another source", () => render("b.mp4")],
])("stops the download on %s", async (_name, leave) => {
  let signal!: AbortSignal;
  stream((given) => {
    signal = given;
    // As fetch does: the body fails once the request is aborted.
    const body = new ReadableStream({
      start: (stream) => given.addEventListener("abort", () => stream.error(given.reason)),
    });
    return Promise.resolve(new Response(body));
  });
  await render("a.mp4");
  await media("error");
  expect(signal.aborted).toBe(false);
  await leave();
  expect(signal.aborted).toBe(true);
  expect(create).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("Couldn't play");
});

it("does not download a file it can't decode, or blame its link", async () => {
  const fetched = stream(mp4);
  await render("a.mp4");
  await media("error", { error: { code: 3 } });
  expect(fetched).not.toHaveBeenCalled();
  expect(container.textContent).toContain("a format this browser can't play");
  expect(container.textContent).not.toContain("expired");
});

it.each([
  "//host/share/a.mp4",
  "\\\\host\\share\\a.mp4",
  "ht\ttps://example.com/a.mp4",
  "\u007fhttps://example.com/a.mp4",
  " https://example.com/a.mp4",
  "",
])("mounts no player for %j", async (src) => {
  await render(src);
  expect(load).not.toHaveBeenCalled();
  expect(container.querySelector("video, video-player, button")).toBeNull();
  expect(container.textContent).toMatch(/^Couldn't play (a\.mp4|the video): Video needs/);
});

it("names the poster it can't show", async () => {
  const loadImage = Object.assign(async () => ({ ok: false, error: "not found" }), {
    peek: () => null,
  });
  runtime.loadImage = loadImage as unknown as UiRuntime["loadImage"];
  await act(async () =>
    root.render(
      <UiRuntimeContext value={runtime}>
        <Video props={{ src: "a.mp4", poster: "/home/me/shots/poster.png" }} />
      </UiRuntimeContext>,
    ),
  );
  const error = container.querySelector('[title="/home/me/shots/poster.png"]')!;
  expect(error.textContent).toContain("poster.png: not found");
});

it("shimmers, and keeps the poster button's row, until the video and bb's player are in", async () => {
  let finish!: (result: VideoUrl) => void;
  load.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
  const loadImage = Object.assign(() => new Promise<never>(() => {}), {
    peek: () => null,
    size: () => null,
    rememberSize() {},
    forget() {},
  });
  await act(async () =>
    root.render(
      <UiRuntimeContext value={{ ...runtime, loadImage }}>
        <Video props={{ src: "a.mp4", poster: "poster.png" }} />
      </UiRuntimeContext>,
    ),
  );
  expect(loading()?.classList).toContain("animate-pulse");
  expect(container.textContent).not.toContain("Loading video");
  expect(container.querySelector("figcaption .animate-pulse")).not.toBeNull();
  await act(async () => finish(bytes));
  await playerSettled();
  expect(player()).not.toBeNull();
  expect(container.querySelector("figcaption .animate-pulse")).not.toBeNull();
});

it("shows no browser controls while bb's player may still load", async () => {
  plugin.id = "genui-slow";
  await mount("a.mp4");
  expect(player()).toBeNull();
  expect(loading()).not.toBeNull();
  await act(async () => plugin.settled());
  await playerSettled();
  expect(player().controls).toBe(true);
});

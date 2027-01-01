// @vitest-environment jsdom
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act, fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { UiRuntimeContext, type UiRuntime, type VideoUrl } from "../../block/runtime";
import type { Props } from "../../block/values";
import { VideoReview } from "./VideoReview";

const pair = {
  name: "Practice",
  before: "before.mp4",
  after: "$BB_THREAD_STORAGE/after.mp4",
  fps: 30,
  markers: [
    { label: "Ready", frame: 0 },
    { label: "Impact", frame: 45 },
    { label: "Land", frame: 89 },
    { label: "Past the end", frame: 100 },
  ],
};
const single = { name: "Side camera", after: "solo.webm", fps: 24 };
const props = { scenes: [pair, single] };
const blob = (file: string): VideoUrl => ({
  ok: true,
  owned: true,
  url: `blob:${file}`,
  expiresAtMs: null,
});
const load = vi.fn<NonNullable<UiRuntime["loadVideo"]>>();
const play = vi.fn<() => Promise<void>>();
const revoke = vi.fn();
const fetched = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
let unmount: (() => void) | undefined;

beforeEach(() => {
  load.mockReset().mockImplementation(async (src) => blob(src));
  revoke.mockReset();
  fetched.mockReset().mockImplementation(async () => new Response("bytes"));
  vi.stubGlobal("fetch", fetched);
  play.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revoke });
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: () => "blob:copy" });
  // jsdom has no decoders. Drive the media clock and ready states explicitly.
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    Object.defineProperty(this, "paused", { configurable: true, value: false });
    return play();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    Object.defineProperty(this, "paused", { configurable: true, value: true });
  });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});

afterEach(() => {
  unmount?.();
  unmount = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(URL, "revokeObjectURL");
  Reflect.deleteProperty(URL, "createObjectURL");
});

function Fixture({ input, threadId = "one" }: { input: Props; threadId?: string }) {
  const runtime: UiRuntime = {
    setValue() {},
    async run() {},
    openFile: null,
    loadImage: null,
    holdHeight: () => () => {},
    readText: null,
    loadVideo: load,
    superseded: false,
    threadId,
    blockKey: null,
  };
  return (
    <UiRuntimeContext value={runtime}>
      <VideoReview props={input} />
    </UiRuntimeContext>
  );
}

async function mount(input: Props = props) {
  const page = renderSlot({ component: Fixture }, { input }, { pluginId: "genui" });
  unmount = () => page.lifecycle.unmount();
  await act(async () => {});
  return {
    ...page,
    videos: () => [...page.container.querySelectorAll("video")],
    select: (name: string, value: string) =>
      fireEvent.change(page.getByLabelText(name), { target: { value } }),
    click: (name: string) => fireEvent.click(page.getByLabelText(name)),
    frame: () => Number(page.getByLabelText("Seek frame").getAttribute("aria-valuenow")),
  };
}

function media(video: HTMLVideoElement, event: string, values: Partial<HTMLVideoElement> = {}) {
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(video, key, { configurable: true, writable: true, value });
  }
  fireEvent(video, new Event(event));
}

function ready(video: HTMLVideoElement, duration = 3) {
  media(video, "loadedmetadata", { duration, readyState: 4, videoHeight: 720, videoWidth: 1280 });
  media(video, "canplay");
}

it("loads only the active pair, requests the first frame on metadata-only hosts and never autoplays", async () => {
  const page = await mount();
  expect(load.mock.calls.map(([src]) => src).sort()).toEqual([pair.before, pair.after].sort());
  const [after, before] = page.videos();
  for (const video of [after, before]) {
    expect(video.preload).toBe("metadata");
    expect(video.playsInline && video.muted && !video.autoplay).toBe(true);
    media(video, "loadedmetadata", { duration: 3, readyState: 1 });
    expect(video.currentTime).toBeGreaterThan(0);
    expect(video.currentTime).toBeLessThan(1 / 30);
  }
  expect(page.frame()).toBe(0);
  expect(play).not.toHaveBeenCalled();
  await act(async () => {
    page.select("Scene", "1");
  });
  expect(page.videos()).toHaveLength(1);
  expect(page.videos()[0].src).toBe("blob:solo.webm");
  expect(page.queryByLabelText("Comparison mode")).toBeNull();
  expect(revoke).toHaveBeenCalledTimes(2);
  expect(after.hasAttribute("src") || before.hasAttribute("src")).toBe(false);
  expect(play).not.toHaveBeenCalled();
});

it("uses media time for both clips, corrects drift and pins a paused frame at the selected speed", async () => {
  const page = await mount();
  const [after, before] = page.videos();
  ready(after);
  ready(before);
  page.select("Playback speed", "0.25");
  expect([after.playbackRate, before.playbackRate]).toEqual([0.25, 0.25]);
  page.click("Play");
  expect([after.paused, before.paused]).toEqual([false, false]);
  media(after, "timeupdate", { currentTime: 1.52 });
  expect(page.frame()).toBe(45);
  expect(before.currentTime).toBe(1.52);
  page.click("Pause");
  expect([after.paused, before.paused]).toEqual([true, true]);
  expect(before.currentTime).toBe(after.currentTime);
  page.click("Play");
  page.click("Next frame");
  expect([after.paused, before.paused]).toEqual([true, true]);
  expect(page.frame()).toBe(46);
});

it("uses an inclusive region and resumes a loop seek when both paused and waiting decoders can proceed", async () => {
  const page = await mount();
  const [after, before] = page.videos();
  ready(after);
  ready(before);
  page.click("Loop region");
  fireEvent.click(page.getByText("Impact"));
  fireEvent.click(page.getByTitle(/Set loop start/));
  page.click("Next frame");
  fireEvent.click(page.getByTitle(/Set loop end/));
  fireEvent.click(page.getByText("Ready"));
  page.click("Play");
  expect(page.frame()).toBe(45);
  media(after, "timeupdate", { currentTime: 46.1 / 30 });
  expect(page.frame()).toBe(46);
  media(after, "timeupdate", { currentTime: 47.1 / 30 });
  expect(page.frame()).toBe(45);
  media(before, "waiting", { readyState: 1, seeking: true });
  expect(before.paused).toBe(false);
  expect(after.paused).toBe(true);
  media(before, "canplay", { readyState: 3 });
  media(before, "seeked", { seeking: false });
  expect([after.paused, before.paused]).toEqual([false, false]);
  media(before, "waiting", { readyState: 1, seeking: true });
  page.click("Pause");
  media(before, "seeked", { readyState: 3, seeking: false });
  expect([after.paused, before.paused]).toEqual([true, true]);
});

it("leaves native input and slider keys alone, and scopes shortcuts to this review", async () => {
  const page = await mount({ ...props, mode: "wipe" });
  for (const video of page.videos()) ready(video);
  fireEvent.keyDown(page.getByLabelText("Next frame"), { key: "ArrowRight" });
  expect(page.frame()).toBe(1);
  for (const name of ["Wipe divider", "Scene", "Playback speed", "Seek frame"]) {
    fireEvent.keyDown(page.getByLabelText(name), { key: "k" });
  }
  fireEvent.keyDown(document, { key: "k" });
  expect(play).not.toHaveBeenCalled();
  fireEvent.keyDown(page.getByLabelText("Seek frame"), { key: "ArrowRight" });
  expect(page.frame()).toBe(2);
  fireEvent.keyDown(page.getByLabelText("Wipe divider"), { key: "ArrowLeft" });
  expect(page.frame()).toBe(2);
});

it("tracks presented media timestamps at fractional rates and drops canceled decoder callbacks", async () => {
  const page = await mount({ scenes: [{ ...single, fps: 29.97 }] });
  const [video] = page.videos();
  ready(video, 4.004);
  type DecoderFrame = (now: number, frame: { mediaTime: number }) => void;
  const callbacks = new Map<number, DecoderFrame>();
  let id = 0;
  Object.defineProperties(video, {
    requestVideoFrameCallback: {
      value: (callback: DecoderFrame) => {
        callbacks.set(++id, callback);
        return id;
      },
    },
    cancelVideoFrameCallback: { value: (key: number) => callbacks.delete(key) },
  });
  page.click("Play");
  const frame = callbacks.get(1)!;
  callbacks.delete(1);
  act(() => frame(999_999, { mediaTime: 1.001 }));
  expect(page.frame()).toBe(30);
  media(video, "timeupdate", { currentTime: 1 });
  expect(page.frame()).toBe(30);
  expect(callbacks.size).toBe(1);
  const canceled = callbacks.get(2)!;
  page.click("Pause");
  expect(callbacks.size).toBe(0);
  page.click("Next frame");
  expect(Math.floor(video.currentTime * 29.97)).toBe(31);
  page.click("Play");
  act(() => canceled(1_000_000, { mediaTime: 3.003 }));
  expect(page.frame()).toBe(31);
  expect(callbacks.size).toBe(1);
  page.lifecycle.unmount();
  expect(callbacks.size).toBe(0);
  expect(video.paused).toBe(true);
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:solo.webm");
});

it("replays the common range at a natural end and stops both sides at the last frame otherwise", async () => {
  const page = await mount();
  const [after, before] = page.videos();
  ready(after, 5);
  ready(before, 3);
  fireEvent.click(page.getByText("Impact"));
  page.click("Loop region");
  fireEvent.click(page.getByTitle(/Set loop start/));
  page.click("Play");
  media(before, "ended", { ended: true, paused: true, currentTime: 3 });
  expect([after.paused, before.paused]).toEqual([false, false]);
  expect(after.currentTime).toBe(before.currentTime);
  expect(page.frame()).toBe(45);
  page.click("Loop region");
  media(before, "ended", { ended: true, paused: true, currentTime: 3 });
  expect(page.frame()).toBe(89);
  expect([after.paused, before.paused]).toEqual([true, true]);
  page.click("Play");
  expect(page.frame()).toBe(0);
  expect([after.paused, before.paused]).toEqual([false, false]);
});

it("stops both videos if the OS pauses one and ignores a superseded play rejection", async () => {
  let reject!: (error: Error) => void;
  play.mockImplementationOnce(
    () =>
      new Promise((_, fail) => {
        reject = fail;
      }),
  );
  const page = await mount();
  const [after, before] = page.videos();
  ready(after);
  ready(before);
  page.click("Play");
  media(before, "pause", { paused: true });
  expect(after.paused).toBe(true);
  page.click("Play");
  await act(async () => reject(new Error("interrupted")));
  expect([after.paused, before.paused]).toEqual([false, false]);
  expect(page.queryByText("Retry video")).toBeNull();
  await act(async () => {
    page.select("Scene", "1");
  });
  expect([after.paused, before.paused]).toEqual([true, true]);
  expect(page.videos()[0].paused).toBe(true);
});

it("keeps the active frame and media elements in the embedded fullscreen fallback", async () => {
  const page = await mount();
  const [after, before] = page.videos();
  ready(after);
  ready(before);
  fireEvent.click(page.getByText("Impact"));
  await act(async () => {
    page.click("Enter fullscreen");
  });
  const exit = page.getByLabelText("Exit fullscreen");
  expect(page.videos()[0]).toBe(after);
  expect(page.videos()[1]).toBe(before);
  fireEvent.keyDown(exit, { key: "Escape" });
  expect(page.getByLabelText("Enter fullscreen")).toBeTruthy();
  expect(page.frame()).toBe(45);
  expect(load).toHaveBeenCalledTimes(2);
});

/** Links to files on another machine, expired already. */
function stream() {
  load.mockImplementation(async (src) => ({
    ok: true,
    url: `https://bb.test/${src}`,
    owned: false,
    expiresAtMs: 1,
  }));
}
const failure = (video: HTMLVideoElement) => act(async () => media(video, "error"));

it("downloads once, ends in an error that names the file, and Retry works", async () => {
  stream();
  const page = await mount({ scenes: [{ ...single, after: "/home/me/clips/solo.webm" }] });
  const [video] = page.videos();
  let failures = 0;
  while (page.queryByText("Retry video") === null && failures < 20) {
    failures++;
    ready(video);
    media(video, "canplay", { seeking: true });
    await failure(video);
  }
  expect([failures, load.mock.calls.length, fetched.mock.calls.length]).toEqual([2, 2, 1]);
  const error = page.getByText(/Couldn't play solo\.webm: the file could not be loaded/);
  expect(error.getAttribute("title")).toBe("/home/me/clips/solo.webm");
  await act(async () => {
    fireEvent.click(page.getByText("Retry video"));
  });
  expect(page.videos()[0].src).toContain("https://bb.test/");
  expect(page.queryByText("Retry video")).toBeNull();
});

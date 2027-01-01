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

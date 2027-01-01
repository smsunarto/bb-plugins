// @vitest-environment jsdom
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act, fireEvent, within } from "@testing-library/react";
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

it("keeps both decoders on the selected frame through swaps, wipes and repeated single steps", async () => {
  const page = await mount();
  const [after, before] = page.videos();
  ready(after, 4);
  expect(page.getByLabelText("Play").hasAttribute("disabled")).toBe(true);
  ready(before, 3);
  fireEvent.click(page.getByText("Impact"));
  expect(page.frame()).toBe(45);
  expect(Math.floor(after.currentTime * 30)).toBe(45);
  expect(before.currentTime).toBe(after.currentTime);
  fireEvent.click(page.getByText("Before"));
  expect(before.style.clipPath).toContain("0%");
  fireEvent.click(page.getByText("Wipe"));
  page.select("Wipe divider", "28");
  expect(before.style.clipPath).toContain("72%");
  fireEvent.click(within(page.getByLabelText("Comparison mode")).getByText("After"));
  expect(before.style.clipPath).toContain("100%");
  expect(page.videos()[0]).toBe(after);
  expect(page.videos()[1]).toBe(before);
  expect(load).toHaveBeenCalledTimes(2);
  expect(page.frame()).toBe(45);
  page.click("Next frame");
  expect(page.frame()).toBe(46);
  page.click("Previous frame");
  expect(page.frame()).toBe(45);
  fireEvent.click(page.getByText("Land"));
  page.click("Next frame");
  expect(page.frame()).toBe(89);
  expect(Math.floor(before.currentTime * 30)).toBe(89);
  expect(page.getByText("Past the end").closest("button")?.disabled).toBe(true);
  fireEvent.click(page.getByText("Ready"));
  page.click("Previous frame");
  expect(page.frame()).toBe(0);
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

it("discards late reads after a thread change and only revokes owned URLs", async () => {
  let finish!: (url: VideoUrl) => void;
  load.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const input = { scenes: [single] };
  const page = await mount(input);
  load.mockResolvedValueOnce({
    ok: true,
    owned: false,
    url: "https://bb.test/lease",
    expiresAtMs: 123,
  });
  await act(async () => page.lifecycle.rerender(<Fixture input={input} threadId="two" />));
  await act(async () => finish(blob("old")));
  expect(page.videos()[0].src).toBe("https://bb.test/lease");
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:old");
  page.lifecycle.unmount();
  expect(revoke).toHaveBeenCalledTimes(1);
});

it("refuses a network URL before loading, and surfaces a retryable host failure", async () => {
  const page = await mount({ scenes: [{ ...single, after: "https://example.org/a.mp4" }] });
  expect(load).not.toHaveBeenCalled();
  expect(page.getByText(/Download remote/)).toBeTruthy();
  load.mockResolvedValueOnce({ ok: false, error: "Host unavailable" });
  await act(async () => page.lifecycle.rerender(<Fixture input={{ scenes: [single] }} />));
  expect(page.getByText(/Host unavailable/)).toBeTruthy();
  await act(async () => {
    fireEvent.click(page.getByText("Retry video"));
  });
  expect(page.videos()[0].src).toBe("blob:solo.webm");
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

it("does not run the faster side ahead when both clips need data after seeking", async () => {
  const page = await mount();
  const [after, before] = page.videos();
  ready(after);
  ready(before);
  page.click("Play");
  media(before, "seeking", { readyState: 1, seeking: true });
  media(after, "waiting", { readyState: 1, seeking: true });
  media(before, "canplay", { readyState: 4, seeking: false });
  expect(before.paused).toBe(true);
  expect(after.paused).toBe(false);
  media(after, "seeked", { readyState: 2, seeking: false });
  expect([after.paused, before.paused]).toEqual([false, false]);
  expect(page.queryByText(/Buffering/)).toBeNull();
});

it("bounds a stalled host read, cancels the peer and releases any late blob", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let finish!: (result: VideoUrl) => void;
  load.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const page = await mount();
  act(() => {
    vi.advanceTimersByTime(31_000);
  });
  expect(page.getByText("Retry video")).toBeTruthy();
  expect(revoke).toHaveBeenCalledWith(`blob:${pair.before}`);
  await act(async () => finish(blob("late")));
  expect(revoke).toHaveBeenCalledWith("blob:late");
  expect(page.videos().every((video) => !video.hasAttribute("src"))).toBe(true);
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

it("downloads only the clip that failed, and goes on at the same frame, speed and play state", async () => {
  for (const [frame, playing] of [
    [0, false],
    [45, false],
    [45, true],
  ] as const) {
    stream();
    fetched.mockClear();
    vi.mocked(HTMLMediaElement.prototype.load).mockClear();
    const page = await mount();
    const [after, before] = page.videos();
    ready(after);
    ready(before);
    page.select("Playback speed", "0.5");
    if (frame) fireEvent.click(page.getByText("Impact"));
    if (playing) page.click("Play");
    await failure(before);
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(fetched.mock.calls[0][0]).toBe(`https://bb.test/${pair.before}`);
    expect([after.paused, before.src]).toEqual([true, "blob:copy"]);
    expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled();
    expect(after.src).toContain("https://bb.test/");
    // A new source starts from the beginning, at normal speed.
    media(before, "emptied", { currentTime: 0, playbackRate: 1, readyState: 0 });
    ready(before);
    expect(page.frame()).toBe(frame);
    expect(Math.floor(before.currentTime * 30)).toBe(frame);
    expect(before.playbackRate).toBe(0.5);
    expect([after.paused, before.paused]).toEqual([!playing, !playing]);
    unmount?.();
    expect(revoke).toHaveBeenLastCalledWith("blob:copy");
  }
});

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

it("does not download a file it can't decode", async () => {
  stream();
  const page = await mount({ scenes: [single] });
  await act(async () => media(page.videos()[0], "error", { error: { code: 3 } as MediaError }));
  expect(fetched).not.toHaveBeenCalled();
  expect(page.getByText(/a format this browser can't play/)).toBeTruthy();
});

it("downloads a clip whose stream has no length, and names it when the copy has none either", async () => {
  stream();
  const page = await mount({ scenes: [single] });
  const [video] = page.videos();
  const endless = { duration: Number.POSITIVE_INFINITY, readyState: 1 };
  await act(async () => media(video, "loadedmetadata", endless));
  expect(video.src).toBe("blob:copy");
  media(video, "loadedmetadata", endless);
  expect(fetched).toHaveBeenCalledTimes(1);
  expect(
    page.getByText("Couldn't play solo.webm: the recording has no usable duration."),
  ).toBeTruthy();
});

it("lets a slow download finish, and stops one that stalls", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  stream();
  let body!: ReadableStreamDefaultController;
  fetched.mockResolvedValue(
    new Response(new ReadableStream({ start: (made) => void (body = made) })),
  );
  const page = await mount({ scenes: [single] });
  await failure(page.videos()[0]);
  for (let chunk = 0; chunk < 3; chunk++) {
    await act(async () => {
      vi.advanceTimersByTime(20_000);
      body.enqueue(new Uint8Array(8));
      await new Promise((resolve) => setImmediate(resolve));
    });
    expect(page.queryByText("Retry video")).toBeNull();
  }
  const { signal } = fetched.mock.calls[0][1];
  expect(signal!.aborted).toBe(false);
  act(() => {
    vi.advanceTimersByTime(30_000);
  });
  expect(page.getByText("Retry video")).toBeTruthy();
  expect(signal!.aborted).toBe(true);
});

it.each(["//host/share/a.mp4", "ht\ttps://example.com/a.mp4", " https://example.com/a.mp4"])(
  "loads nothing for a pair with %j",
  async (before) => {
    const page = await mount({ scenes: [{ ...pair, before }] });
    expect(load).not.toHaveBeenCalled();
    expect(page.getByText(/Couldn't play a\.mp4: Download remote recordings/)).toBeTruthy();
  },
);

it("returns a clip sped up to catch up to the selected speed", async () => {
  const page = await mount();
  const [after, before] = page.videos();
  ready(after);
  ready(before);
  page.select("Playback speed", "0.5");
  page.click("Play");
  before.currentTime = 1;
  media(after, "timeupdate", { currentTime: 1 + 1 / 30 });
  expect(before.playbackRate).toBeCloseTo(0.52);
  page.click("Pause");
  expect(before.playbackRate).toBe(0.5);
});

it("does not go on, or stop a seek, while a clip that has data is still seeking", async () => {
  const page = await mount();
  const [after, before] = page.videos();
  ready(after);
  ready(before);
  page.click("Play");
  Object.defineProperty(after, "seeking", { configurable: true, writable: true, value: true });
  media(before, "waiting", { readyState: 1, seeking: true });
  expect([after.paused, before.paused]).toEqual([false, false]);
  media(before, "canplay", { readyState: 4 });
  expect(page.getByText(/Buffering/)).toBeTruthy();
  media(before, "seeked", { seeking: false });
  expect(page.getByText(/Buffering/)).toBeTruthy();
  media(after, "seeked", { seeking: false });
  expect(page.queryByText(/Buffering/)).toBeNull();
  expect([after.paused, before.paused]).toEqual([false, false]);
});

it("ignores more errors during a download, and waits for both copies", async () => {
  stream();
  const answers: ((response: Response) => void)[] = [];
  fetched.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
  const page = await mount();
  const [after, before] = page.videos();
  ready(after);
  ready(before);
  await failure(after);
  await failure(before);
  await failure(before);
  expect(fetched).toHaveBeenCalledTimes(2);
  expect(page.queryByText("Retry video")).toBeNull();
  const play = page.getByLabelText("Play");
  await act(async () => answers[0](new Response("bytes")));
  ready(after);
  expect(play.hasAttribute("disabled")).toBe(true);
  await act(async () => answers[1](new Response("bytes")));
  ready(before);
  expect(play.hasAttribute("disabled")).toBe(false);
});

it("starts no deadline for a chunk that arrives after another clip failed", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  stream();
  let deliver!: (chunk: { done: boolean; value: Uint8Array }) => void;
  const reader = { read: () => new Promise((resolve) => (deliver = resolve)) };
  fetched.mockResolvedValue({ ok: true, body: { getReader: () => reader } } as unknown as Response);
  const page = await mount();
  const [after, before] = page.videos();
  await failure(after);
  await act(async () => media(before, "error", { error: { code: 3 } as MediaError }));
  expect(page.getByText(/Couldn't play before\.mp4/)).toBeTruthy();
  await act(async () => deliver({ done: false, value: new Uint8Array(8) }));
  expect(vi.getTimerCount()).toBe(0);
});

it("gives no length or frame until the recordings are in", async () => {
  const page = await mount();
  const time = () => page.container.querySelector('[aria-label="Loading the recording"]');
  expect(time()).not.toBeNull();
  expect(page.container.textContent).not.toMatch(/0:00|F0/);
  for (const video of page.videos()) ready(video);
  expect(time()).toBeNull();
  expect(page.container.textContent).toContain("0:03");
});

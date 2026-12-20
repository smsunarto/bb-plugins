import type { ReviewScene } from "../../core/video-review";
import type { UiRuntime, VideoUrl } from "../runtime";

type Lease = Extract<VideoUrl, { ok: true }>;
type Track = {
  video: HTMLVideoElement;
  src: string;
  lease: Lease | null;
  renewing: boolean;
  duration: number;
  dispose: () => void;
};

type Region = { start: number; end: number };
type PlaybackState = {
  status: "loading" | "ready" | "buffering" | { error: string };
  playing: boolean;
  rate: number;
  last: number;
  aspect: number;
  loop: Region | null;
};

// Seek inside a frame, not right on its rounded presentation timestamp. Even
// matched CFR WebMs can round the same nominal time to different milliseconds.
function frameTime(frame: number, fps: number): number {
  return frame === 0 ? 0 : (frame + 0.25) / fps;
}

function release(track: Track) {
  if (track.lease?.owned) URL.revokeObjectURL(track.lease.url);
  track.lease = null;
  track.duration = 0;
  if (track.video.hasAttribute("src")) {
    track.video.removeAttribute("src");
    track.video.load();
  }
}

/**
 * One transport per scene. After is always the clock, including in Before
 * mode. View changes only affect clipping, never which decoder is running.
 * Only the timeline subscribes to individual frames.
 */
export class ReviewPlayback {
  private tracks: Track[] = [];
  private loader: UiRuntime["loadVideo"] = null;
  private listeners = new Set<() => void>();
  private frame = 0;
  private cancelTick: (() => void) | null = null;
  private timeout: number | undefined;
  private run = 0;
  private state: PlaybackState = {
    status: "loading",
    playing: false,
    rate: 1,
    last: 0,
    aspect: 16 / 9,
    loop: null,
  };

  constructor(private readonly scene: ReviewScene) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  snapshot = () => this.state;
  position = () => this.frame;

  private update(change: Partial<PlaybackState>) {
    if (change.status !== undefined) {
      window.clearTimeout(this.timeout);
      // Network and decoder waits have a deadline. Playback itself is
      // driven exclusively by the video's media clock.
      if (change.status === "loading" || change.status === "buffering") {
        this.timeout = window.setTimeout(
          () => this.fail("Video stopped responding. Check the host connection and retry."),
          30_000,
        );
      }
    }
    this.state = { ...this.state, ...change };
    this.notify();
  }

  private notify() {
    for (const listener of this.listeners) listener();
  }

  connect(after: HTMLVideoElement, before: HTMLVideoElement | null, load: UiRuntime["loadVideo"]) {
    this.loader = load;
    this.tracks = [this.bind(after, this.scene.after)];
    if (before && this.scene.before) this.tracks.push(this.bind(before, this.scene.before));
    this.update({ status: "loading" });
    for (const track of this.tracks) void this.read(track);
    return () => this.disconnect();
  }

  private disconnect() {
    window.clearTimeout(this.timeout);
    this.stop();
    for (const track of this.tracks) {
      track.dispose();
      release(track);
    }
    this.tracks = [];
  }

  private bind(video: HTMLVideoElement, src: string): Track {
    const events = new AbortController();
    const track: Track = {
      video,
      src,
      duration: 0,
      lease: null,
      renewing: false,
      dispose: () => events.abort(),
    };
    const on = (name: keyof HTMLMediaElementEventMap, listener: () => void) =>
      video.addEventListener(name, listener, { signal: events.signal });
    on("loadedmetadata", () => this.metadata(track));
    on("error", () => this.mediaError(track));
    on("ended", () => {
      if (video.ended && this.state.playing && this.state.status === "ready") this.finish();
    });
    on("pause", () => {
      // Media keys or the OS can pause one of the decoders independently.
      if (
        video.paused &&
        !video.ended &&
        !video.error &&
        this.state.playing &&
        this.state.status === "ready"
      )
        this.pause();
    });
    on("waiting", () => this.waitForData(video));
    on("canplay", () => {
      track.renewing = false;
      this.resumeIfReady();
    });
    on("seeked", () => this.resumeIfReady());
    on("playing", () => this.resumeIfReady());
    on("timeupdate", () => {
      // Offscreen videos may still send timeupdate without presenting
      // frames. Never let a late clock reading overwrite the decoded PTS.
      if (video !== this.tracks[0]?.video || !this.state.playing) return;
      if (
        typeof video.requestVideoFrameCallback !== "function" ||
        Math.floor(video.currentTime * this.scene.fps) > this.frame + 1
      )
        this.sample();
    });
    return track;
  }

  private waitForData(video: HTMLVideoElement) {
    if (!this.state.playing || this.state.status !== "ready" || video.readyState >= 3) return;
    // A metadata-preloaded decoder may wait indefinitely for more bytes if
    // paused in the middle of a loop seek. Leave hungry decoders running.
    this.cancelClock();
    this.update({ status: "buffering" });
    this.holdReadyTracks();
  }

  private holdReadyTracks() {
    for (const { video: peer } of this.tracks) {
      if (peer.readyState >= 3 && !peer.paused && !peer.seeking) peer.pause();
    }
  }

  private resumeIfReady() {
    if (this.state.status !== "buffering") return;
    if (this.tracks.some(({ video }) => video.readyState < 2 || video.seeking)) {
      this.holdReadyTracks();
      return;
    }
    this.update({ status: "ready" });
    this.start();
  }

  private async read(track: Track) {
    if (!this.tracks.includes(track)) return;
    if (!this.loader) return this.fail("Videos can't be loaded on this surface.");
    if (/^[a-z][a-z0-9+.-]*:/i.test(track.src) && !/^[a-z]:[\\/]/i.test(track.src)) {
      return this.fail("Download remote recordings into $BB_THREAD_STORAGE first.");
    }
    let result: VideoUrl;
    try {
      result = await this.loader(track.src, track.renewing);
    } catch (cause) {
      result = { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
    if (!this.tracks.includes(track)) {
      if (result.ok && result.owned) URL.revokeObjectURL(result.url);
      return;
    }
    if (!result.ok) return this.fail(`Couldn't open ${track.src}. ${result.error}`);
    track.lease = result;
    track.video.src = result.url;
  }

  private mediaError(track: Track) {
    if (!track.lease || typeof this.state.status === "object") return;
    const decode = track.video.error?.code === 3;
    const expires = track.lease.expiresAtMs;
    if (expires !== null && !decode && !track.renewing) {
      this.stop();
      track.renewing = true;
      release(track);
      this.update({ status: "loading" });
      void this.read(track);
      return;
    }
    this.fail(
      expires !== null && expires <= Date.now() && !decode
        ? "The playback link expired. Retry when the host is available."
        : `Couldn't play ${track.src}. Check the connection and video format.`,
    );
  }

  private fail(error: string) {
    this.disconnect();
    this.update({ status: { error }, playing: false });
  }

  private metadata(track: Track) {
    if (!track.lease || typeof this.state.status === "object") return;
    if (!Number.isFinite(track.video.duration) || track.video.duration <= 0) {
      this.fail("This recording has no usable duration.");
      return;
    }
    track.duration = track.video.duration;
    // Some WebKit hosts leave a paused metadata-only video blank. A tiny
    // seek into frame zero requests that frame without opting into auto.
    if (this.frame === 0 && track.video.readyState < 2) {
      track.video.currentTime = Math.min(0.001, 0.25 / this.scene.fps);
    }
    if (this.tracks.some((t) => !t.duration)) return;
    const { videoWidth, videoHeight } = this.tracks[0].video;
    const duration = Math.min(...this.tracks.map((t) => t.duration));
    const last = Math.max(0, Math.round(duration * this.scene.fps) - 1);
    if (!Number.isSafeInteger(last)) return this.fail("Check the recording's frame rate.");
    const loop = this.state.loop;
    this.update({
      status: "ready",
      aspect: videoWidth && videoHeight ? videoWidth / videoHeight : this.state.aspect,
      last,
      loop: loop && loop.end <= last ? loop : null,
    });
    if (this.frame > 0) this.seek(this.frame);
    this.setRate(this.state.rate);
    if (this.state.playing) this.start();
  }

  private cancelClock() {
    this.run++;
    this.cancelTick?.();
    this.cancelTick = null;
  }

  private stop() {
    this.cancelClock();
    for (const { video } of this.tracks) if (!video.paused) video.pause();
  }

  private start() {
    this.cancelClock();
    const id = this.run;
    for (const { video } of this.tracks) {
      void video.play().catch(() => {
        // Pausing a pending play rejects its promise. A stale rejection
        // must never pause a later play or fail the next scene.
        if (id === this.run && !video.error) this.fail("Playback was interrupted. Try again.");
      });
    }
    this.schedule();
  }

  private schedule() {
    const { video } = this.tracks[0];
    const id = this.run;
    const tick = (time?: number) => {
      if (id !== this.run) return;
      this.cancelTick = null;
      this.sample(time);
      if (this.state.playing && this.state.status === "ready" && !this.cancelTick) this.schedule();
    };
    if (typeof video.requestVideoFrameCallback === "function") {
      const id = video.requestVideoFrameCallback((_, frame) => tick(frame.mediaTime));
      this.cancelTick = () => video.cancelVideoFrameCallback(id);
    } else {
      const id = requestAnimationFrame(() => tick());
      this.cancelTick = () => cancelAnimationFrame(id);
    }
  }

  private sample(presentationTime?: number) {
    const [after, before] = this.tracks;
    if (this.state.status !== "ready" || !after || after.video.seeking) return;
    const { fps } = this.scene;
    const time = after.video.currentTime;
    const current =
      presentationTime === undefined ? Math.floor(time * fps) : Math.round(presentationTime * fps);
    const { loop, last, rate } = this.state;
    if (current > (loop?.end ?? last)) {
      this.finish();
      return;
    }
    if (before && !before.video.seeking && before.video.readyState >= 3) {
      const drift = (time - before.video.currentTime) * fps;
      if (Math.abs(drift) > 1.5) before.video.currentTime = time;
      // Let small offsets settle without repeatedly flushing the decoder.
      const corrected =
        Math.abs(drift) > 0.3 && Math.abs(drift) <= 1.5
          ? rate * (1 + Math.sign(drift) * 0.04)
          : rate;
      if (before.video.playbackRate !== corrected) before.video.playbackRate = corrected;
    }
    if (this.frame !== current) {
      this.frame = current;
      this.notify();
    }
  }

  private finish() {
    const { loop, last } = this.state;
    if (!loop) return this.pause(last);
    this.seek(loop.start);
    if (this.tracks.some((t) => t.video.paused)) {
      this.stop();
      this.start();
    }
  }

  private pause(frame = this.frame) {
    this.stop();
    this.update({
      playing: false,
      status: this.state.status === "buffering" ? "ready" : this.state.status,
    });
    if (this.state.status === "ready") this.seek(frame);
  }

  toggle = () => {
    if (this.state.playing) return this.pause();
    if (this.state.status !== "ready") return;
    const { loop, last } = this.state;
    if (loop && (this.frame < loop.start || this.frame > loop.end)) this.seek(loop.start);
    if (!loop && this.frame >= last) this.seek(0);
    this.update({ playing: true });
    this.start();
  };

  private seek(frame: number) {
    if (this.state.status !== "ready") return;
    this.frame = Math.max(0, Math.min(Math.round(frame), this.state.last));
    const time = frameTime(this.frame, this.scene.fps);
    for (const { video } of this.tracks) {
      if (video.currentTime !== time) video.currentTime = time;
      if (video.playbackRate !== this.state.rate) video.playbackRate = this.state.rate;
    }
    this.notify();
  }

  jump = (frame: number) => {
    if (this.state.playing) this.pause(frame);
    else this.seek(frame);
  };

  step = (by: number) => this.jump(this.frame + by);

  setRate = (rate: number) => {
    for (const { video } of this.tracks) video.playbackRate = rate;
    if (rate !== this.state.rate) this.update({ rate });
  };

  toggleLoop = () => {
    const { loop, last } = this.state;
    if (this.state.status !== "ready" || !last) return;
    this.update({ loop: loop ? null : { start: 0, end: last } });
  };

  setBoundary = (edge: "start" | "end") => {
    const { last, loop } = this.state;
    if (this.state.status !== "ready" || !last) return;
    const start = edge === "start" ? Math.min(this.frame, last - 1) : (loop?.start ?? 0);
    const end = edge === "end" ? Math.max(1, this.frame) : (loop?.end ?? last);
    this.update({
      loop: {
        start: edge === "end" && start >= end ? 0 : start,
        end: edge === "start" && end <= start ? last : end,
      },
    });
  };
}

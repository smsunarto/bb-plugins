import { IconButton } from "../kit/iconButton";
import { useViewer } from "./viewer";
import { experimental_usePluginId } from "@get-bb/plugin-sdk/app";
import { persistedStore } from "../../block/reservedHeight";
import { createElement, useEffect, useRef, useState, type CSSProperties } from "react";
import { useUiRuntime, type UiRuntime } from "../../block/runtime";
import { optionalText, text, type Props } from "../../block/values";
import { ErrorLine } from "../content/display";
import { useHeightHold, useImageUrl } from "../content/media";
import { cannotPlay, copyVideo, isFilePath, UNPLAYABLE } from "./video-copy";
import { fileName } from "../../../core/components/evidence/compare";
import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";

type Playback =
  | { status: "loading" }
  | { status: "ready"; url: string; owned: boolean }
  | { status: "failed"; error: string };

const playerLoads = new Map<string, Promise<boolean>>();
const sizes = persistedStore("bb.genui.videoSizes", 200);
/** The module is a separate server asset: BB's app builder does not split imports. */
function loadPlayer(pluginId: string): Promise<boolean> {
  const url = `/api/v1/plugins/${encodeURIComponent(pluginId)}/http/video-player.js`;
  const cached = playerLoads.get(url);
  if (cached) return cached;
  const pending = import(/* @vite-ignore */ url).then(
    () => Boolean(customElements.get("video-player") && customElements.get("video-skin")),
    () => {
      playerLoads.delete(url);
      return false;
    },
  );
  playerLoads.set(url, pending);
  return pending;
}

const PLAYER_STYLE: CSSProperties = {
  display: "block",
  width: "100%",
  minWidth: 0,
};
/** Placed on the player's box: a height of 100% ignores that box's maximum in WebKit. */
const SKIN_STYLE = {
  position: "absolute",
  inset: 0,
  "--media-border-radius": "var(--radius-lg, 0.5rem)",
  "--media-font-family": "var(--font-sans)",
};
/**
 * Full screen shows the skin's own container, which only a style inside the
 * skin can reach: black around the picture, and the controls clear of a
 * phone's cutout and home indicator. A wide screen has one bar of controls
 * (content), a narrow one a bar at the bottom (primary) and buttons in the top
 * corner (secondary).
 */
const FULL_SCREEN_CSS = `
.media-container:fullscreen > slot::slotted(video) {
  border-radius: 0 !important;
  background: var(--media-background) !important;
}
.media-container:fullscreen .video-controls-content {
  margin: 0 env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
}
@container media-root (width < 32rem) {
  .media-container:fullscreen .video-controls-primary {
    margin: 0 env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  }
  .media-container:fullscreen .video-controls-secondary {
    margin: env(safe-area-inset-top) env(safe-area-inset-right) 0 0;
  }
}
`;
function styleFullScreen(skin: HTMLElement | null) {
  // No root: the player did not load, and the browser's own full screen shows the video.
  if (!skin?.shadowRoot) return;
  const style = document.createElement("style");
  style.textContent = FULL_SCREEN_CSS;
  skin.shadowRoot.append(style);
  return () => style.remove();
}

export function Video({ props }: { props: Props }) {
  const src = text(props.src).trim();
  const { threadId, loadVideo } = useUiRuntime();
  const [retry, setRetry] = useState(0);
  if (!isFilePath(src))
    return (
      <VideoError
        src={src}
        error="Video needs a local file path. Download remote clips into $BB_THREAD_STORAGE first."
      />
    );
  if (loadVideo === null)
    return <VideoError src={src} error="Videos can't be loaded on this surface." />;
  // Reset decoding, error and playback state together when the requested file changes.
  return (
    <VideoFile
      key={`${threadId ?? "gallery"}|${src}|${retry}`}
      onRetry={() => setRetry((value) => value + 1)}
      loadVideo={loadVideo}
      src={src}
      poster={optionalText(props.poster)?.trim() || null}
      caption={optionalText(props.caption)?.trim() || null}
    />
  );
}

function VideoError({ src, error, onRetry }: { src: string; error: string; onRetry?: () => void }) {
  return (
    <div className="flex flex-col items-start gap-2">
      <ErrorLine message={cannotPlay(src, error)} title={src} />
      {onRetry === undefined ? null : (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="max-md:min-h-11 pointer-coarse:min-h-11"
          onClick={onRetry}
        >
          Retry video
        </Button>
      )}
    </div>
  );
}

function VideoFile({
  loadVideo,
  src,
  poster,
  caption,
  onRetry,
}: {
  loadVideo: NonNullable<UiRuntime["loadVideo"]>;
  src: string;
  poster: string | null;
  caption: string | null;
  onRetry: () => void;
}) {
  const { threadId } = useUiRuntime();
  const pluginId = experimental_usePluginId();
  const sizeKey = JSON.stringify([threadId, src]);
  const [size, setSize] = useState(() => sizes.store().entry(sizeKey));
  /** The browser could not stream it: play a downloaded copy. */
  const [copy, setCopy] = useState(false);
  const [playback, setPlayback] = useState<Playback>({ status: "loading" });
  /** Whether bb's player draws the controls; null until it has loaded or failed to. */
  const [enhanced, setEnhanced] = useState<boolean | null>(null);
  const resume = useRef<{
    time: number;
    playing: boolean;
    rate: number;
    muted: boolean;
  } | null>(null);
  const image = useImageUrl(poster);
  const { open, viewer } = useViewer(
    image.status === "ready"
      ? [{ url: image.url, alt: caption ? `${caption} poster` : "Video poster", caption: null }]
      : [],
  );

  useEffect(() => {
    let active = true;
    void loadPlayer(pluginId).then((ready) => {
      if (active) setEnhanced(ready);
      return ready;
    });
    return () => {
      active = false;
    };
  }, [pluginId]);

  useEffect(() => {
    let active = true;
    const download = new AbortController();
    let ownedUrl: string | null = null;
    const read = async () => {
      try {
        const result = await (copy ? copyVideo(src, loadVideo, download.signal) : loadVideo(src));
        if (!active) {
          if (result.ok && result.owned) URL.revokeObjectURL(result.url);
          return;
        }
        if (!result.ok) {
          setPlayback({ status: "failed", error: result.error });
          return;
        }
        ownedUrl = result.owned ? result.url : null;
        setPlayback({ status: "ready", url: result.url, owned: result.owned });
      } catch (cause) {
        if (active)
          setPlayback({
            status: "failed",
            error: cause instanceof Error ? cause.message : String(cause),
          });
      }
    };
    void read();
    return () => {
      active = false;
      download.abort();
      if (ownedUrl !== null) URL.revokeObjectURL(ownedUrl);
    };
  }, [src, loadVideo, copy]);

  const loading = playback.status === "loading" || enhanced === null;
  useHeightHold(loading);

  if (playback.status === "failed")
    return <VideoError src={src} error={playback.error} onRetry={onRetry} />;

  const aspectRatio = size === null ? "16 / 9" : `${size[0]} / ${size[1]}`;

  return (
    <figure className="relative m-0 flex min-w-0 flex-col gap-2">
      {loading ? (
        <Skeleton
          // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- Skeleton is a div.
          role="status"
          aria-label="Loading video"
          style={{ aspectRatio }}
          className="max-h-[32rem] w-full rounded-lg"
        />
      ) : (
        createElement(
          "video-player",
          // The size is here, not on the video, which fills whatever shows it: this box in the
          // chat, the screen in full screen. The box stays, so the chat does not scroll meanwhile.
          { style: { ...PLAYER_STYLE, position: "relative", aspectRatio, maxHeight: "32rem" } },
          createElement(
            "video-skin",
            { style: SKIN_STYLE, ref: styleFullScreen },
            // Recordings may be silent; never invent a timed captions track.
            // oxlint-disable-next-line jsx-a11y/media-has-caption
            <video
              key={playback.url}
              src={playback.url}
              poster={image.status === "ready" ? image.url : undefined}
              aria-label={caption ?? "Video recording"}
              controls={!enhanced}
              playsInline
              preload="metadata"
              className="block size-full rounded-lg bg-surface-recessed object-contain [&:fullscreen]:rounded-none [&:fullscreen]:bg-black"
              onLoadedMetadata={(event) => {
                const pending = resume.current;
                if (pending !== null) {
                  resume.current = null;
                  const video = event.currentTarget;
                  video.currentTime = Math.min(
                    pending.time,
                    Number.isFinite(video.duration) ? video.duration : pending.time,
                  );
                  video.playbackRate = pending.rate;
                  video.muted = pending.muted;
                  if (pending.playing) void video.play().catch(() => undefined);
                }
                const { videoWidth, videoHeight } = event.currentTarget;
                if (videoWidth > 0 && videoHeight > 0) {
                  sizes.store().set(sizeKey, videoWidth, videoHeight);
                  sizes.save();
                  setSize([videoWidth, videoHeight]);
                }
              }}
              onError={(event) => {
                const video = event.currentTarget;
                // A copy has nothing to fall back to, and MEDIA_ERR_DECODE is about the bytes.
                if (playback.owned || video.error?.code === 3) {
                  if (playback.owned) URL.revokeObjectURL(playback.url);
                  setPlayback({ status: "failed", error: UNPLAYABLE });
                  return;
                }
                resume.current = {
                  time: video.currentTime,
                  playing: !video.paused && !video.ended,
                  rate: video.playbackRate,
                  muted: video.muted,
                };
                setCopy(true);
                setPlayback({ status: "loading" });
              }}
            />,
          ),
        )
      )}
      {viewer}
      {caption === null && (poster === null || image.status === "failed") ? null : (
        <figcaption className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1">{caption}</span>
          {/* Under the player: pressing the poster plays the video, and the player's own controls fill its corners. */}
          {image.status === "ready" ? (
            <IconButton
              label="View video poster"
              onClick={(event) => open(0, event.currentTarget)}
              className="shrink-0 max-md:size-11 pointer-coarse:size-11"
            >
              <Icon name="Eye" aria-hidden />
            </IconButton>
          ) : poster !== null && image.status === "loading" ? (
            <Skeleton
              aria-hidden
              className="size-6 shrink-0 max-md:size-11 pointer-coarse:size-11"
            />
          ) : null}
        </figcaption>
      )}
      {poster !== null && image.status === "failed" ? (
        <ErrorLine
          message={`Couldn't show the poster ${fileName(poster)}: ${image.error}`}
          title={poster}
        />
      ) : null}
    </figure>
  );
}

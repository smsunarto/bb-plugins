import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { CompactButton, buttonVariants } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Slider } from "@bb-plugins/ui/slider";
import { Toggle } from "@bb-plugins/ui/toggle";
import { cn } from "@bb-plugins/ui/utils";
import {
  readVideoReview,
  type ReviewMode,
  type ReviewScene,
} from "../../../core/components/media/video-review";
import { useHeldPlace } from "../../block/heldPlace";
import { useUiRuntime } from "../../block/runtime";
import type { Props } from "../../block/values";
import { ACCENT } from "../kit/colors";
import { ErrorLine } from "../content/display";
import { Segmented } from "../kit/frame";
import { useHeightHold } from "../content/media";
import { NO_BB_SWIPE } from "./viewer";
import { ReviewPlayback } from "./video-review-playback";

const MODES = [
  { value: "before", label: "Before" },
  { value: "after", label: "After" },
  { value: "wipe", label: "Wipe" },
] as const;
const TOUCH = "max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11";
const SPEEDS = [0.25, 0.5, 0.75, 1];

export function VideoReview({ props }: { props: Props }) {
  const read = useMemo(() => readVideoReview(props.scenes, props.mode), [props.scenes, props.mode]);
  const { threadId } = useUiRuntime();
  if (!read.ok) return <ErrorLine message={read.error} />;
  return (
    <Review
      key={JSON.stringify([threadId, read.mode])}
      scenes={read.scenes}
      initialMode={read.mode}
    />
  );
}

// A native picker opens above the browser's fullscreen layer. A select
// portaled to the body would open behind the two videos in fullscreen.
function Picker({
  label,
  value,
  text,
  onChange,
  children,
  className,
}: {
  label: string;
  value: number;
  text: string;
  onChange: (value: number) => void;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label
      className={cn(
        buttonVariants({ variant: "ghost", size: "sm" }),
        "relative min-w-0 justify-start gap-1 border-0 px-1 after:pointer-events-none has-focus-visible:ring-2 has-focus-visible:ring-ring",
        TOUCH,
        className,
      )}
    >
      <span className="truncate" title={text} aria-hidden>
        {text}
      </span>
      <Icon name="ChevronDown" aria-hidden />
      <select
        aria-label={label}
        title={text}
        value={value}
        className="absolute inset-0 size-full cursor-pointer text-base opacity-0"
        onChange={(event) => onChange(Number(event.currentTarget.value))}
      >
        {children}
      </select>
    </label>
  );
}

function Review({ scenes, initialMode }: { scenes: ReviewScene[]; initialMode: ReviewMode }) {
  const [index, setIndex] = useState(0);
  const [mode, setMode] = useState(initialMode);
  const [retry, setRetry] = useState(0);
  const [full, setFull] = useState(false);
  const root = useRef<HTMLElement>(null);
  const { place, hold } = useHeldPlace(full);
  const scene = scenes[index] ?? scenes[0];

  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const sync = () => setFull(document.fullscreenElement === element);
    element.addEventListener("fullscreenchange", sync);
    return () => element.removeEventListener("fullscreenchange", sync);
  }, []);

  const fullscreen = async () => {
    const element = root.current;
    if (!element) return;
    if (document.fullscreenElement === element) {
      await document.exitFullscreen();
    } else if (full) {
      element.hidePopover?.();
      element.removeAttribute("popover");
      setFull(false);
    } else {
      hold();
      try {
        await element.requestFullscreen();
      } catch {
        // Embedded WebKit may not expose element fullscreen. Lift the same
        // player into the top layer so playback and keyboard focus survive.
        if (element.isConnected) {
          if (typeof element.showPopover === "function") {
            element.popover = "manual";
            element.showPopover();
          }
          setFull(true);
        }
      }
    }
  };

  return (
    <div ref={place} className="min-w-0">
      <section
        aria-label="Video review"
        ref={root}
        className={cn(
          "@container flex min-w-0 flex-col gap-2 text-sm text-foreground",
          full &&
            "fixed inset-0 m-0 size-full max-h-none max-w-none overflow-y-auto overscroll-contain border-0 bg-background pt-[max(0.75rem,env(safe-area-inset-top))] pr-[max(0.75rem,env(safe-area-inset-right))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        )}
        onKeyDownCapture={(event) => {
          if (full && event.key === "Escape") {
            event.stopPropagation();
            event.preventDefault();
            void fullscreen();
          }
        }}
      >
        <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-1.5">
          {scenes.length > 1 ? (
            <Picker
              label="Scene"
              value={scenes.indexOf(scene)}
              onChange={setIndex}
              text={scene.name}
              className="max-w-full min-w-16 flex-1"
            >
              {scenes.map((option, i) => (
                <option key={JSON.stringify([option.after, option.name, i])} value={i}>
                  {option.name}
                </option>
              ))}
            </Picker>
          ) : (
            <span className="min-w-0 flex-1 truncate font-semibold" title={scene.name}>
              {scene.name}
            </span>
          )}
          {scene.before !== null && (
            <Segmented<ReviewMode>
              label="Comparison mode"
              options={MODES}
              value={mode}
              onChange={setMode}
            />
          )}
        </div>
        <Scene
          key={JSON.stringify([index, scene.before, scene.after, scene.fps, retry])}
          scene={scene}
          mode={scene.before ? mode : "after"}
          full={full}
          fullscreen={fullscreen}
          retry={() => setRetry((value) => value + 1)}
        />
      </section>
    </div>
  );
}

type SceneProps = {
  scene: ReviewScene;
  mode: ReviewMode;
  full: boolean;
  fullscreen: () => void;
  retry: () => void;
};

function Scene({ scene, mode, full, fullscreen, retry }: SceneProps) {
  const [player] = useState(() => new ReviewPlayback(scene));
  const state = useSyncExternalStore(player.subscribe, player.snapshot, player.snapshot);
  const { loadVideo } = useUiRuntime();
  const before = useRef<HTMLVideoElement>(null);
  const after = useRef<HTMLVideoElement>(null);
  const [wipe, setWipe] = useState(50);
  const loading = state.status === "loading";
  useHeightHold(loading);

  useEffect(() => {
    if (after.current) return player.connect(after.current, before.current, loadVideo);
  }, [loadVideo, player]);

  const beforePercent = { before: 100, after: 0, wipe }[mode];
  return (
    <div
      className={cn("flex min-w-0 flex-col gap-1", full && "flex-1")}
      onKeyDownCapture={(event) => handleKey(event, player, fullscreen)}
    >
      <div
        className={cn(
          "relative w-full shrink-0 overflow-hidden",
          full ? "min-h-32 flex-1 bg-black" : "max-h-[32rem] rounded-lg bg-surface-recessed",
        )}
        style={full ? undefined : { aspectRatio: state.aspect }}
      >
        {/* Review recordings are muted and have no caption track. */}
        {/* oxlint-disable-next-line jsx-a11y/media-has-caption */}
        <video
          ref={after}
          muted
          playsInline
          preload="metadata"
          disablePictureInPicture
          aria-label={`${scene.name} – After`}
          className="absolute inset-0 size-full object-contain"
        />
        {scene.before !== null && (
          // oxlint-disable-next-line jsx-a11y/media-has-caption
          <video
            ref={before}
            muted
            playsInline
            preload="metadata"
            disablePictureInPicture
            aria-label={`${scene.name} – Before`}
            className={cn(
              "absolute inset-0 size-full object-contain",
              full ? "bg-black" : "bg-surface-recessed",
            )}
            style={{ clipPath: `inset(0 ${100 - beforePercent}% 0 0)` }}
          />
        )}
        {loading && (
          <Skeleton className="absolute inset-0 flex items-center justify-center text-xs text-muted-foreground">
            <output>{state.playing ? "Reconnecting…" : "Loading video…"}</output>
          </Skeleton>
        )}
        {typeof state.status === "object" && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-surface-recessed p-3">
            <ErrorLine message={state.status.error} title={state.status.file} />
            <CompactButton variant="outline" className={TOUCH} onClick={retry}>
              Retry video
            </CompactButton>
          </div>
        )}
        {!loading &&
          typeof state.status === "string" &&
          (mode === "wipe" ? (
            <Wipe value={wipe} onChange={setWipe} />
          ) : (
            <CompactButton
              variant="plain"
              aria-label={state.playing ? "Pause video" : "Play video"}
              onClick={player.toggle}
              className={cn(
                "absolute inset-0 size-full focus-visible:ring-inset",
                full ? "rounded-none" : "rounded-lg",
              )}
            />
          ))}
        {state.status === "buffering" && (
          <output className="pointer-events-none absolute top-2 left-2 rounded-md bg-background/85 px-2 py-1 text-xs">
            Buffering…
          </output>
        )}
      </div>
      <Controls player={player} scene={scene} full={full} fullscreen={fullscreen} />
      {scene.markers.length > 0 && <Markers player={player} markers={scene.markers} />}
    </div>
  );
}

function Wipe({ value, onChange }: { value: number; onChange: (value: number) => void }) {
  return (
    <div className="absolute inset-0 select-none" {...NO_BB_SWIPE}>
      <input
        type="range"
        aria-label="Wipe divider"
        aria-valuetext={`${value}% Before on the left, ${100 - value}% After on the right`}
        min={0}
        max={100}
        step={1}
        value={value}
        onChange={(event) => onChange(event.currentTarget.valueAsNumber)}
        className="peer absolute inset-0 m-0 size-full cursor-ew-resize touch-none opacity-0"
      />
      <div
        aria-hidden
        className="pointer-events-none absolute inset-y-0 w-0.5 -translate-x-1/2 bg-foreground shadow-md peer-focus-visible:ring-2 peer-focus-visible:ring-ring"
        style={{ left: `${value}%` }}
      />
      <div
        aria-hidden
        className="pointer-events-none absolute top-[min(85%,calc(100%-1.75rem))] flex h-9 w-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-foreground text-background shadow-md peer-focus-visible:ring-2 peer-focus-visible:ring-ring"
        style={{ left: `clamp(0.75rem, ${value}%, 100% - 0.75rem)` }}
      >
        <Icon name="DragDropHorizontal" />
      </div>
      <span
        aria-hidden
        className="pointer-events-none absolute top-2 left-2 rounded-md bg-background/85 px-1.5 py-0.5 text-xs"
      >
        Before
      </span>
      <span
        aria-hidden
        className="pointer-events-none absolute top-2 right-2 rounded-md bg-background/85 px-1.5 py-0.5 text-xs"
      >
        After
      </span>
    </div>
  );
}

function handleKey(event: KeyboardEvent, player: ReviewPlayback, fullscreen: () => void) {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
  const target = event.target;
  if (!(target instanceof HTMLElement) || target.closest('select,input,[role="slider"]')) return;
  switch (event.key.toLowerCase()) {
    case " ":
      if (target.closest("button")) return;
      player.toggle();
      break;
    case "k":
      player.toggle();
      break;
    case "arrowleft":
    case ",":
      player.step(-1);
      break;
    case "arrowright":
    case ".":
      player.step(1);
      break;
    case "i":
      player.setBoundary("start");
      break;
    case "o":
      player.setBoundary("end");
      break;
    case "l":
      player.toggleLoop();
      break;
    case "f":
      fullscreen();
      break;
    default:
      return;
  }
  event.preventDefault();
  event.stopPropagation();
}

function Controls({
  player,
  scene,
  full,
  fullscreen,
}: Pick<SceneProps, "scene" | "full" | "fullscreen"> & {
  player: ReviewPlayback;
}) {
  const state = useSyncExternalStore(player.subscribe, player.snapshot, player.snapshot);
  const { playing, rate, loop, last } = state;
  const disabled = state.status !== "ready";
  const play = playing ? "Pause" : "Play";
  const expand = full ? "Exit fullscreen" : "Enter fullscreen";
  return (
    <>
      <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-x-1 tabular-nums">
        <CompactButton
          variant="ghost"
          size="icon"
          className={TOUCH}
          aria-label={play}
          title={`${play} (K)`}
          disabled={disabled && !playing}
          onClick={player.toggle}
        >
          <Icon name={playing ? "Pause" : "Play"} aria-hidden />
        </CompactButton>
        <Timeline scene={scene} player={player} />
        <div className="flex shrink-0 items-center">
          <CompactButton
            variant="ghost"
            size="icon"
            className={TOUCH}
            aria-label="Previous frame"
            title="Previous frame (←)"
            onClick={() => player.step(-1)}
            disabled={disabled}
          >
            <Icon name="ChevronLeft" aria-hidden />
          </CompactButton>
          <CompactButton
            variant="ghost"
            size="icon"
            className={TOUCH}
            aria-label="Next frame"
            title="Next frame (→)"
            onClick={() => player.step(1)}
            disabled={disabled}
          >
            <Icon name="ChevronRight" aria-hidden />
          </CompactButton>
        </div>
        <Picker label="Playback speed" value={rate} text={`${rate}×`} onChange={player.setRate}>
          {SPEEDS.map((speed) => (
            <option key={speed} value={speed}>
              {speed}×
            </option>
          ))}
        </Picker>
        <Toggle
          size="sm"
          aria-label="Loop region"
          title="Loop region (L)"
          className={cn("px-1", TOUCH)}
          disabled={disabled || !last}
          pressed={!!loop}
          onPressedChange={player.toggleLoop}
        >
          <Icon name="Repeat" aria-hidden />
        </Toggle>
        <CompactButton
          variant="ghost"
          size="icon"
          className={TOUCH}
          aria-label={expand}
          title={`${expand} (F)`}
          onClick={fullscreen}
        >
          <Icon name={full ? "Minimize2" : "Maximize2"} aria-hidden />
        </CompactButton>
      </div>
      {loop && (
        <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-1 tabular-nums">
          <CompactButton
            variant="outline"
            size="sm"
            className={cn("flex-1", TOUCH)}
            disabled={disabled}
            title="Set loop start to current frame (I)"
            onClick={() => player.setBoundary("start")}
          >
            Set in · {loop.start}
          </CompactButton>
          <CompactButton
            variant="outline"
            size="sm"
            className={cn("flex-1", TOUCH)}
            disabled={disabled}
            title="Set loop end to current frame (O)"
            onClick={() => player.setBoundary("end")}
          >
            Set out · {loop.end}
          </CompactButton>
          <CompactButton
            variant="ghost"
            size="sm"
            className={TOUCH}
            disabled={disabled}
            onClick={() => player.jump(loop.start)}
          >
            Go to in
          </CompactButton>
        </div>
      )}
    </>
  );
}

function timecode(seconds: number) {
  const hundredths = Math.floor(seconds * 100);
  return `${Math.floor(hundredths / 6000)}:${String(Math.floor(hundredths / 100) % 60).padStart(2, "0")}.${String(hundredths % 100).padStart(2, "0")}`;
}

function Timeline({ player, scene }: { player: ReviewPlayback; scene: ReviewScene }) {
  const frame = useSyncExternalStore(player.subscribe, player.position, player.position);
  const { last, loop, status } = player.snapshot();
  const time = timecode(frame / scene.fps);
  const loading = status === "loading";
  const detail = loading
    ? "Loading the recording"
    : `Frame ${frame} of ${last} at ${scene.fps} fps · ${time}`;
  const percent = (value: number) => `${(value / (last || 1)) * 100}%`;
  return (
    <div className="order-first flex min-w-0 basis-full items-center gap-2 @min-[34rem]:order-none @min-[34rem]:flex-1">
      <div className="relative min-w-0 flex-1" {...NO_BB_SWIPE}>
        <Slider
          className="h-8 max-md:h-11 pointer-coarse:h-11"
          min={0}
          max={last || 1}
          step={1}
          value={[frame]}
          thumbLabel="Seek frame"
          thumbValueText={detail}
          disabled={status !== "ready" || !last}
          onValueChange={([next]) => player.jump(next)}
        />
        {loop && (
          <span
            aria-hidden
            className="pointer-events-none absolute top-[calc(50%+0.625rem)] h-0.5 rounded-full"
            style={{
              left: percent(loop.start),
              right: percent(last - loop.end),
              backgroundColor: ACCENT,
            }}
          />
        )}
      </div>
      {loading ? (
        <Skeleton
          // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- Skeleton is a div.
          role="status"
          aria-label={detail}
          className="h-3 w-24 shrink-0 rounded-sm @min-[25rem]:w-28"
        />
      ) : (
        <span className="min-w-0 truncate text-xs text-muted-foreground" title={detail}>
          {time}{" "}
          <span className="hidden @min-[25rem]:inline">
            / {timecode((last + 1) / scene.fps).slice(0, -3)}{" "}
          </span>
          <span className="font-medium text-foreground">F{frame}</span>
        </span>
      )}
    </div>
  );
}

function Markers({ player, markers }: { player: ReviewPlayback; markers: ReviewScene["markers"] }) {
  // The parser orders markers by frame. Only re-render the buttons when the
  // playhead crosses a marker, even if the timeline advances at 120 fps.
  const current = () => {
    const frame = player.position();
    let low = 0;
    let high = markers.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (markers[middle].frame > frame) high = middle;
      else low = middle + 1;
    }
    return low - 1;
  };
  const active = useSyncExternalStore(player.subscribe, current, current);
  const { status, last } = player.snapshot();
  return (
    <nav aria-label="Jump to marker" className="flex min-w-0 shrink-0 flex-wrap gap-1">
      {markers.map(({ frame, label }, index) => (
        <CompactButton
          key={JSON.stringify([frame, label, index])}
          variant={active === index ? "default" : "outline"}
          size="sm"
          className={cn("min-w-0 max-w-full grow shrink px-2", TOUCH)}
          title={`${label} · Frame ${frame}`}
          disabled={status !== "ready" || frame > last}
          aria-current={active === index ? "step" : undefined}
          onClick={() => player.jump(frame)}
        >
          <span className="truncate">{label}</span>
        </CompactButton>
      ))}
    </nav>
  );
}

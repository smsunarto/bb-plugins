// Codex's effort slider: the level's name above a pill track whose white fill
// runs to a round thumb, with a dot at each stop. The thumb follows the finger 1:1, with a
// haptic tick as it crosses each stop; on release it settles to the nearest stop and that
// level applies. A tap on the track glides the thumb to the finger. The header holds the speed
// and agent-option buttons at the left and, on desktop, a reset button at the right.
import {
  useCallback,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { isLastInputKeyboard } from "@bb-plugins/ui/overlay-trigger";
import { cn } from "@bb-plugins/ui/utils";
import { haptic } from "@bb-plugins/ui/lib/native-shell";
import type { TraitOption } from "../../core/traits";

export function EffortSlider(props: {
  options: readonly TraitOption[];
  current: string | null;
  /** The phone sheet's larger slider; the desktop menu's is smaller. */
  large: boolean;
  /** Take focus on mount, after the menu places its own, when the menu was opened from the keyboard. */
  focusFromKeyboard?: boolean;
  onChange(id: string): void | Promise<unknown>;
  /** Beside the name, at the left: the speed and agent-option buttons. */
  leading?: ReactNode;
  /** Beside the name, at the right: the desktop panel's reset button. */
  trailing?: ReactNode;
  /** In a menu, Up and Down leave the slider for the buttons above it. */
  onArrowUpDown?(key: "ArrowUp" | "ArrowDown"): void;
}) {
  const { options, large, focusFromKeyboard } = props;
  const attachTrack = useCallback(
    (node: HTMLDivElement | null) => {
      // Read at mount, not inside the frame: a pointer open leaves focus, and no ring, on the
      // menu, and keyboard navigation right after mount must not let a late frame steal focus.
      if (!node || !focusFromKeyboard || !isLastInputKeyboard()) return;
      const menu = node.closest('[role="menu"]');
      const frame = requestAnimationFrame(() => {
        if (!isLastInputKeyboard()) return;
        const active = document.activeElement;
        if (menu && active && active !== menu && menu.contains(active)) return;
        node.focus({ preventScroll: true });
      });
      return () => cancelAnimationFrame(frame);
    },
    [focusFromKeyboard],
  );
  // The stop nearest the finger while dragging, then the applied pick until BB settles it.
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  // Only the latest pick may clear the pending stop; an earlier one settling must not.
  const latestCommit = useRef(0);

  const currentIndex = options.findIndex((option) => option.id === (pendingId ?? props.current));
  const index = dragIndex ?? (currentIndex === -1 ? null : currentIndex);
  const active = index === null ? null : options[index];
  const last = options.length - 1;
  const size = large ? SHEET : MENU;

  const moveTo = (next: number) => {
    if (next !== index) haptic("selection");
    setDragIndex(next);
  };

  const commit = (next: number) => {
    setDragIndex(null);
    const option = options[next];
    if (!option || next === currentIndex) return;
    const pick = ++latestCommit.current;
    setPendingId(option.id);
    void Promise.resolve(props.onChange(option.id)).finally(() => {
      if (pick === latestCommit.current) setPendingId(null);
    });
  };

  const drag = useThumbDrag({
    size,
    last,
    // The thumb rests at the chosen stop.
    rest: index === null ? null : stopFraction(index, last),
    onStop: moveTo,
    onRelease: commit,
    onCancel: () => setDragIndex(null),
  });

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // In a menu, Up and Down move between the slider and the buttons instead.
    if (props.onArrowUpDown && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      props.onArrowUpDown(event.key);
      return;
    }
    const from = index ?? 0;
    const next = keyStop(event.key, from, last);
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (next !== from) haptic("selection");
    commit(next);
  };

  const label = (
    <span
      aria-hidden
      title={active?.label}
      className={cn("min-w-0 truncate text-center font-semibold text-foreground", size.label)}
    >
      {active?.label ?? "Choose effort"}
    </span>
  );

  return (
    <div data-t3-effort-slider="" className={size.root}>
      {large && !props.leading && !props.trailing ? (
        label
      ) : (
        // Equal side columns keep the name centred whatever each side holds.
        <div className="grid w-full grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1">
          <span className="flex min-w-0 items-center gap-1">{props.leading}</span>
          {label}
          <span className="flex min-w-0 justify-end">{props.trailing}</span>
        </div>
      )}
      <div className={size.frame}>
        <div
          ref={attachTrack}
          // A native range input on iOS ignores a tap on the track.
          // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role
          role="slider"
          tabIndex={0}
          aria-label="Effort"
          aria-valuemin={0}
          aria-valuemax={last}
          aria-valuenow={index ?? 0}
          aria-valuetext={active?.label}
          data-dragging={dragIndex !== null ? "" : undefined}
          {...drag.handlers}
          onKeyDown={onKeyDown}
          className="@container relative cursor-pointer touch-none select-none rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          style={{ height: size.thumb } satisfies CSSProperties}
        >
          <EffortTrack options={options} size={size} shown={drag.shown} tracking={drag.tracking} />
        </div>
      </div>
    </div>
  );
}

type SliderSize = typeof SHEET;

/**
 * The groove, fill, stop dots and thumb. Fill and thumb move along the stops' span by
 * transform, so a drag repaints on the compositor rather than laying out each frame. The
 * thumb measures the span in the track's container units, so nothing wider than the track
 * moves and no layer reaches past it into a scrolling sheet's overflow.
 */
function EffortTrack(props: {
  options: readonly TraitOption[];
  size: SliderSize;
  /** Where the thumb sits along the stops, 0 to 1, or null with no level chosen. */
  shown: number | null;
  /** While the finger drags, thumb and fill follow it with no transition. */
  tracking: boolean;
}) {
  const { options, size, shown } = props;
  const radius = size.thumb / 2;
  const last = options.length - 1;
  // The fill is a full-width layer inside the groove's clip, so % is the track's width.
  const fillAt = (at: number) => `translateX(calc((100% - ${2 * radius}px) * ${at - 1}))`;
  // The thumb moves by `translate`, not `transform`: its press scale would multiply a
  // transform's offset and run the thumb ahead of the finger.
  const thumbAt = (at: number) => `calc((100cqw - ${2 * radius}px) * ${at} - 50%) -50%`;
  const fillMotion = props.tracking
    ? "transition-none"
    : "transition-transform duration-150 ease-out motion-reduce:transition-none";
  // The thumb's press scale always eases; its place does only when the finger lets go.
  const thumbMotion = props.tracking ? "transition-[scale]" : "transition-[translate,scale]";
  // A dot the fill has reached sits on the fill.
  const reached = (stop: number) => shown !== null && stopFraction(stop, last) <= shown + 1e-6;

  return (
    <>
      <div
        className={cn("absolute inset-x-0 top-1/2 -translate-y-1/2 rounded-full", size.groove)}
        style={{ height: size.bar }}
      />
      {shown === null ? null : (
        // The groove's shape clips a full-width fill, so the fill's left cap stays put.
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 overflow-hidden rounded-full"
          style={{ height: size.bar }}
        >
          <div
            data-t3-effort-fill=""
            className={cn("size-full rounded-full bg-foreground", fillMotion)}
            style={{ transform: fillAt(shown) }}
          />
        </div>
      )}
      {options.map((option, stop) => (
        <span
          key={option.id}
          aria-hidden
          className={cn(
            "absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full transition-colors duration-150",
            size.dot,
            reached(stop) ? "bg-background/25" : "bg-foreground/30",
          )}
          style={{
            left: `calc(${radius}px + (100% - ${2 * radius}px) * ${stopFraction(stop, last)})`,
          }}
        />
      ))}
      {shown === null ? null : (
        <span
          data-t3-effort-thumb=""
          aria-hidden
          className={cn(
            "pointer-events-none absolute top-1/2 rounded-full bg-foreground shadow-md ring-1 ring-black/5 duration-150 ease-out motion-reduce:transition-none in-data-dragging:scale-110",
            thumbMotion,
          )}
          style={{
            left: radius,
            width: size.knob,
            height: size.knob,
            translate: thumbAt(shown),
          }}
        />
      )}
    </>
  );
}

/**
 * One pointer's drag: the pointer, the track read once at press, the grab point, and where the
 * thumb is. Handlers read it rather than render state, which lags a fast flick by a frame.
 */
type DragState = {
  pointer: number;
  left: number;
  span: number;
  grab: number;
  startX: number;
  /** Following the finger; a press on the track waits out the slop first. */
  tracking: boolean;
  at: number;
};

/**
 * Pointer handling for the thumb. While a pointer is down the thumb sits under it (`shown`),
 * keeping where the finger took hold of the thumb; `onStop` hears the nearest stop as it
 * changes, `onRelease` the stop to settle to, and `onCancel` a drag that ended without one.
 */
function useThumbDrag(args: {
  size: SliderSize;
  last: number;
  /** Where the thumb rests when no pointer holds it. */
  rest: number | null;
  onStop(stop: number): void;
  onRelease(stop: number): void;
  onCancel(): void;
}) {
  const { size, last, rest } = args;
  const radius = size.thumb / 2;
  const drag = useRef<DragState | null>(null);
  // While dragging, where the thumb sits along the stops (0 to 1), following the finger.
  const [held, setHeld] = useState<number | null>(null);
  // True once the finger moves: the thumb and fill then track it with no transition.
  const [tracking, setTracking] = useState(false);
  const shown = held ?? rest;
  const nearest = (at: number) => Math.round(at * last);

  const end = () => {
    drag.current = null;
    setHeld(null);
    setTracking(false);
  };

  const follow = (state: DragState, clientX: number) => {
    state.at = fractionAt(state, clientX, radius);
    setHeld(state.at);
    args.onStop(nearest(state.at));
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    // A second finger leaves the drag in progress alone.
    if (event.button !== 0 || drag.current !== null) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const rect = event.currentTarget.getBoundingClientRect();
    const state: DragState = {
      pointer: event.pointerId,
      left: rect.left,
      span: rect.width - 2 * radius,
      grab: 0,
      startX: event.clientX,
      tracking: false,
      at: 0,
    };
    // A press on the thumb takes hold of it where it is on screen, mid-settle included, and
    // holds it there under the finger; a press on the track glides the thumb to the finger.
    const thumb = event.currentTarget.querySelector("[data-t3-effort-thumb]");
    if (thumb) {
      const box = thumb.getBoundingClientRect();
      const thumbX = box.left + box.width / 2;
      if (Math.abs(event.clientX - thumbX) <= size.knob / 2) {
        state.grab = event.clientX - thumbX;
        state.tracking = true;
        setTracking(true);
      }
    }
    drag.current = state;
    follow(state, event.clientX);
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (state?.pointer !== event.pointerId) return;
    // A press's own jitter leaves the glide to a tapped stop running.
    if (!state.tracking && Math.abs(event.clientX - state.startX) < TRACK_SLOP) return;
    state.tracking = true;
    setTracking(true);
    follow(state, event.clientX);
  };

  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (state?.pointer !== event.pointerId) return;
    // A flick from the track can end before any move passed the slop: past it, the
    // release point decides.
    const moved = state.tracking || Math.abs(event.clientX - state.startX) >= TRACK_SLOP;
    const at = moved ? fractionAt(state, event.clientX, radius) : state.at;
    end();
    // The thumb settles from where the finger left it to the nearest stop.
    args.onRelease(nearest(at));
  };

  const onPointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointer !== event.pointerId) return;
    end();
    args.onCancel();
  };

  return {
    shown,
    tracking,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onLostPointerCapture: onPointerCancel,
    },
  };
}

/** Where a pointer at `clientX` puts the thumb along the stops, from 0 to 1. */
function fractionAt(state: DragState, clientX: number, radius: number) {
  if (state.span <= 0) return 0;
  return Math.min(1, Math.max(0, (clientX - state.grab - state.left - radius) / state.span));
}

/** A stop's place along the stops, from 0 to 1. */
function stopFraction(stop: number, last: number) {
  return last === 0 ? 0 : stop / last;
}

/**
 * The phone sheet's slider sits in a bordered well with the thumb inside its fill;
 * the desktop menu's, like Codex's, is a bare bar the thumb overhangs.
 */
const SHEET = {
  root: "flex flex-col items-center gap-4 px-2 pb-3 pt-2",
  label: "max-w-full text-xl",
  frame: "w-full rounded-full border border-border bg-foreground/[0.04] p-2 shadow-inner",
  groove: "",
  thumb: 44,
  bar: 44,
  knob: 36,
  dot: "size-2.5",
};
const MENU: SliderSize = {
  root: "flex w-64 flex-col gap-3 px-2 pb-2 pt-1",
  label: "text-base",
  frame: "w-full",
  groove: "bg-foreground/10",
  thumb: 32,
  bar: 28,
  knob: 32,
  dot: "size-1.5",
};

/** How far a pressed finger moves before the thumb follows it instead of gliding to the stop. */
const TRACK_SLOP = 3;

/** The stop a slider key moves to, or null for keys the slider leaves alone. */
function keyStop(key: string, from: number, last: number) {
  if (key === "ArrowRight" || key === "ArrowUp") return Math.min(last, from + 1);
  if (key === "ArrowLeft" || key === "ArrowDown") return Math.max(0, from - 1);
  if (key === "Home") return 0;
  if (key === "End") return last;
  return null;
}

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type MouseEvent,
  type TouchEvent,
} from "react";
import { haptic } from "@bb-plugins/ui/lib/native-shell";

/**
 * iOS's Fast Haptic Touch duration (Settings > Accessibility > Touch >
 * Haptic Touch, iOS 17+): about 200 ms, against Default's 500 ms, which is
 * also `UILongPressGestureRecognizer.minimumPressDuration`'s default.
 * Apple publishes no figure; 9to5Mac timed both.
 * https://9to5mac.com/2023/06/22/ios-17-fast-long-press-menu/
 */
export const IOS_LONG_PRESS_MS = 200;

/**
 * `UILongPressGestureRecognizer.allowableMovement` default: 10 points. A CSS
 * pixel is a point on iOS, so the tolerance carries over unchanged.
 * https://developer.apple.com/documentation/uikit/uilongpressgesturerecognizer/allowablemovement
 */
export const IOS_LONG_PRESS_ALLOWABLE_MOVEMENT_PX = 10;

/** A hold that landed: the element it started on and where the finger is. */
export interface LongPress<Target> {
  target: Target;
  x: number;
  y: number;
}

interface LongPressOptions<Target> {
  enabled?: boolean;
  /**
   * The thing a press on `element` holds, or null to leave the press alone.
   * One recognizer on a list's container serves every row this way, so a row
   * mounts no handlers or timers of its own.
   */
  resolve: (element: Element) => Target | null;
  /** Whether a held primary mouse button counts, as on a narrow desktop window. */
  mouse?: boolean;
}

/**
 * A long press at iOS's Fast Haptic Touch speed: fires after 200 ms unless
 * the pointer drifts more than 10 px, a second finger lands, or the press
 * ends.
 *
 * A held press paints nothing: the menu or sheet it opens is the feedback.
 *
 * After a fire, the tap's trailing `click` inside the element is swallowed so
 * the row's anchor does not also navigate. Only the element's own DOM subtree
 * counts: React portals bubble through the React tree, so a menu rendered by
 * the same component must not be caught, or its first tap would be cancelled.
 */
export function useIosLongPress<Target>(
  onLongPress: (press: LongPress<Target>) => void,
  { enabled = true, resolve, mouse = true }: LongPressOptions<Target>,
) {
  // The latest callbacks, read when a timer or event lands, so the handlers
  // below keep one identity for the life of the element.
  const latest = useRef({ onLongPress, resolve });
  useLayoutEffect(() => {
    latest.current = { onLongPress, resolve };
  });

  const press = useRef<{
    target: Target;
    x: number;
    y: number;
    fire: ReturnType<typeof setTimeout>;
  } | null>(null);
  const fired = useRef(false);
  const clearFired = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handlers = useMemo(() => {
    // Every path that ends a press goes through here, so a pending fire can
    // never land after the finger has gone.
    const end = () => {
      const current = press.current;
      if (current === null) return;
      press.current = null;
      clearTimeout(current.fire);
    };

    const begin = (element: Element, x: number, y: number) => {
      end();
      fired.current = false;
      const target = latest.current.resolve(element);
      if (target === null) return;
      press.current = {
        target,
        x,
        y,
        fire: setTimeout(() => {
          const current = press.current;
          if (current === null) return;
          fired.current = true;
          haptic("light");
          // The press ends after the callback, which may want the target
          // as it looks while held.
          latest.current.onLongPress({ target: current.target, x: current.x, y: current.y });
          end();
        }, IOS_LONG_PRESS_MS),
      };
    };

    const move = (x: number, y: number) => {
      const current = press.current;
      if (current === null) return;
      if (Math.hypot(x - current.x, y - current.y) > IOS_LONG_PRESS_ALLOWABLE_MOVEMENT_PX) end();
    };

    // Safari's synthetic click follows touchend at once when it comes at
    // all; a later click is a new tap and must go through.
    const release = () => {
      end();
      if (clearFired.current) clearTimeout(clearFired.current);
      clearFired.current = setTimeout(() => {
        fired.current = false;
      }, 300);
    };

    return {
      end,
      props: {
        onTouchStart: (event: TouchEvent<HTMLElement>) => {
          if (event.touches.length !== 1) return end();
          const touch = event.touches[0]!;
          begin(event.target as Element, touch.clientX, touch.clientY);
        },
        onTouchMove: (event: TouchEvent<HTMLElement>) => {
          const touch = event.touches[0];
          if (event.touches.length !== 1 || touch === undefined) end();
          else move(touch.clientX, touch.clientY);
        },
        onTouchEnd: (event: TouchEvent<HTMLElement>) => {
          // Suppress the browser's synthetic trailing click after a long-press
          // already opened a menu or sheet, so lifting the finger never clicks
          // through onto a newly mounted overlay backdrop or underlying row.
          if (fired.current && event.cancelable) event.preventDefault();
          release();
        },
        onTouchCancel: release,
        onMouseMove: (event: MouseEvent<HTMLElement>) => move(event.clientX, event.clientY),
        onMouseUp: release,
        onMouseLeave: end,
        onClickCapture: (event: MouseEvent<HTMLElement>) => {
          if (!fired.current) return;
          if (!event.currentTarget.contains(event.target as Node)) return;
          fired.current = false;
          event.preventDefault();
          event.stopPropagation();
        },
      },
      onMouseDown: (event: MouseEvent<HTMLElement>) => {
        if (event.button === 0) begin(event.target as Element, event.clientX, event.clientY);
      },
    };
  }, []);

  // A hold that outlives its handlers (disabled or unmounted) must not fire.
  const { end } = handlers;
  useEffect(() => {
    if (!enabled) end();
    return end;
  }, [enabled, end]);

  return useMemo(
    () =>
      enabled ? { ...handlers.props, ...(mouse ? { onMouseDown: handlers.onMouseDown } : {}) } : {},
    [enabled, mouse, handlers],
  );
}

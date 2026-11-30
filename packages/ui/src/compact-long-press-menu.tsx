import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { Slot } from "@radix-ui/react-slot";
import { DropdownMenu, DropdownMenuContent } from "./dropdown-menu";
import { isNonImeKey } from "./lib/ime-keyboard";
import { topPersistentDrawerPanel } from "./responsive-overlay";

const LONG_PRESS_MS = 700;
const LONG_PRESS_MOVE_SLOP_PX = 10;
const FLING_STOP_WINDOW_MS = 100;

/**
 * A held target shows no link callout or text selection: iOS starts its own
 * selection under a finger held about 500 ms, before the menu opens. Only while
 * the menu is live, so a fine pointer can still select the target's text.
 */
const LONG_PRESS_TARGET_STYLE: CSSProperties = {
  WebkitTouchCallout: "none",
  WebkitUserSelect: "none",
  userSelect: "none",
};

const CLAIMED_PRESS_EVENT_KEY = Symbol.for("bb.compactLongPressMenu.claimedPressEvent");

function isClaimedPressEvent(event: Event): boolean {
  return Reflect.get(event, CLAIMED_PRESS_EVENT_KEY) === true;
}

function claimPressEvent(event: Event) {
  Reflect.set(event, CLAIMED_PRESS_EVENT_KEY, true);
}

const SCROLL_TIME_STAMPS_KEY = Symbol.for("bb-plugins.compactLongPressMenu.scrollTimeStamps");

/**
 * When each scroller last scrolled, kept on the document with the one capture
 * listener that fills it, so a reloaded copy of this module reuses both instead
 * of adding another listener.
 */
function scrollTimeStamps(ownerDocument: Document): WeakMap<EventTarget, number> {
  const existing: unknown = Reflect.get(ownerDocument, SCROLL_TIME_STAMPS_KEY);
  if (existing instanceof WeakMap) return existing;
  const stamps = new WeakMap<EventTarget, number>();
  Reflect.set(ownerDocument, SCROLL_TIME_STAMPS_KEY, stamps);
  ownerDocument.addEventListener(
    "scroll",
    (event) => {
      if (event.target !== null) {
        stamps.set(event.target, event.timeStamp);
      }
    },
    { capture: true, passive: true },
  );
  return stamps;
}

function lastScrollUnder(element: Element): number {
  const lastScrollTimeStamps = scrollTimeStamps(element.ownerDocument);
  let latest = lastScrollTimeStamps.get(element.ownerDocument) ?? -Infinity;
  for (
    let scroller: Element | null = element;
    scroller !== null;
    scroller = scroller.parentElement
  ) {
    latest = Math.max(latest, lastScrollTimeStamps.get(scroller) ?? -Infinity);
  }
  return latest;
}

/**
 * Keys a menu row acts on. Only these stop at the menu, so a list row around the
 * trigger never also takes them, while every other key goes on to the app's
 * shortcuts on the document.
 */
const ROW_KEYS: ReadonlySet<string> = new Set([
  "Enter",
  " ",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
]);

function stopAtMenu(event: SyntheticEvent) {
  event.stopPropagation();
}

function stopKeyAtMenu(event: ReactKeyboardEvent) {
  if (ROW_KEYS.has(event.key)) event.stopPropagation();
}

interface CompactLongPressMenuProps {
  children: ReactNode;
  disabled?: boolean;
  dragging?: boolean;
  items: ReactNode;
  label: string;
  onOpenChange?: (open: boolean) => void;
}

/**
 * The menu's open state, closed (and reported closed) while the row is dragged.
 * Split out of bb's component only to keep it under the lint's complexity limit.
 */
function useDragAwareOpen(dragging: boolean, onOpenChange: ((open: boolean) => void) | undefined) {
  const [open, setOpen] = useState(false);
  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen && dragging) return;
      setOpen(nextOpen);
      onOpenChange?.(nextOpen);
    },
    [dragging, onOpenChange],
  );

  const [closedForDrag, setClosedForDrag] = useState(false);
  if (dragging && open) {
    setOpen(false);
    setClosedForDrag(true);
  }
  if (!dragging && closedForDrag) {
    setClosedForDrag(false);
  }
  const notifyClosedForDrag = useEffectEvent(() => {
    onOpenChange?.(false);
  });
  useEffect(() => {
    if (closedForDrag) notifyClosedForDrag();
  }, [closedForDrag]);

  return { open, handleOpenChange };
}

/**
 * bb's long-press menu: a touch hold, or a right-click, on `children` opens
 * `items` as a menu, and a quick tap still reaches the control.
 *
 * Mount it only for coarse pointers, or pass `disabled` for fine ones: it also
 * opens on a mouse right-click, and above the compact breakpoint it has no
 * anchor to float from. Wrap it in `CompactViewportOverrideProvider` with
 * `isCompactViewport` to keep the bottom drawer on a tablet.
 *
 * In the drawer, Escape closes only the drawer, not a popover it was opened from.
 */
export function CompactLongPressMenu({
  children,
  disabled = false,
  dragging = false,
  items,
  label,
  onOpenChange,
}: CompactLongPressMenuProps) {
  const { open, handleOpenChange } = useDragAwareOpen(dragging, onOpenChange);
  const [hasOpened, setHasOpened] = useState(false);
  const timerRef = useRef<number | null>(null);
  const pressRef = useRef<{
    pointerId: number;
    x: number;
    y: number;
    target: Element;
    timeStamp: number;
  } | null>(null);
  const suppressClickRef = useRef(false);

  const clearPress = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    pressRef.current = null;
  }, []);

  useEffect(() => clearPress, [clearPress]);

  useEffect(() => {
    if (!disabled) scrollTimeStamps(document);
  }, [disabled]);

  useEffect(() => {
    if (disabled || dragging) {
      clearPress();
      suppressClickRef.current = false;
    }
  }, [clearPress, disabled, dragging]);

  const openMenu = useCallback(() => {
    clearPress();
    setHasOpened(true);
    handleOpenChange(true);
  }, [clearPress, handleOpenChange]);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      suppressClickRef.current = false;
      if (disabled || dragging) {
        return;
      }
      if (event.pointerType !== "touch" && event.pointerType !== "pen") {
        return;
      }
      if (!event.isPrimary) {
        return;
      }
      if (isClaimedPressEvent(event.nativeEvent)) {
        return;
      }
      claimPressEvent(event.nativeEvent);
      clearPress();
      const target = event.currentTarget;
      if (event.timeStamp - lastScrollUnder(target) < FLING_STOP_WINDOW_MS) {
        return;
      }
      pressRef.current = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        target,
        timeStamp: event.timeStamp,
      };
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        const press = pressRef.current;
        if (press === null) {
          return;
        }
        pressRef.current = null;
        if (lastScrollUnder(press.target) >= press.timeStamp) {
          return;
        }
        suppressClickRef.current = true;
        openMenu();
      }, LONG_PRESS_MS);
    },
    [clearPress, disabled, dragging, openMenu],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const press = pressRef.current;
      if (press === null || press.pointerId !== event.pointerId) {
        return;
      }
      if (
        Math.abs(event.clientX - press.x) > LONG_PRESS_MOVE_SLOP_PX ||
        Math.abs(event.clientY - press.y) > LONG_PRESS_MOVE_SLOP_PX
      ) {
        clearPress();
      }
    },
    [clearPress],
  );

  const handlePointerEnd = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (pressRef.current?.pointerId === event.pointerId) {
        clearPress();
      }
    },
    [clearPress],
  );

  const handleContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (dragging) {
        event.preventDefault();
        return;
      }
      if (disabled || event.defaultPrevented) {
        return;
      }
      event.preventDefault();
      if (pressRef.current !== null) {
        suppressClickRef.current = true;
      }
      openMenu();
    },
    [disabled, dragging, openMenu],
  );

  const handleClickCapture = useCallback((event: ReactMouseEvent<HTMLElement> | MouseEvent) => {
    if (!suppressClickRef.current) {
      return;
    }
    suppressClickRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  }, []);

  useEffect(() => {
    if (!open) return;
    const clearSuppressedClick = () => {
      suppressClickRef.current = false;
    };
    document.addEventListener("click", handleClickCapture, true);
    document.addEventListener("pointerdown", clearSuppressedClick, true);
    document.addEventListener("keydown", clearSuppressedClick, true);
    return () => {
      document.removeEventListener("click", handleClickCapture, true);
      document.removeEventListener("pointerdown", clearSuppressedClick, true);
      document.removeEventListener("keydown", clearSuppressedClick, true);
    };
  }, [handleClickCapture, open]);

  // Radix layers, such as a popover the drawer was opened from, close on an Escape
  // they see first, in the capture phase; bb's drawer handles it later. Taken first
  // and marked handled here, one Escape closes only the drawer. As in bb's handler,
  // the top drawer takes it wherever focus is.
  const contentRef = useRef<HTMLDivElement>(null);
  const closeOnEscape = useEffectEvent((event: KeyboardEvent) => {
    if (!isNonImeKey(event, "Escape") || event.defaultPrevented) return;
    const content = contentRef.current;
    const top = content ? topPersistentDrawerPanel(content.ownerDocument) : null;
    if (!content || !top?.contains(content)) return;
    event.preventDefault();
    handleOpenChange(false);
  });
  useEffect(() => {
    if (!open) return;
    const listener = (event: KeyboardEvent) => closeOnEscape(event);
    window.addEventListener("keydown", listener, true);
    return () => window.removeEventListener("keydown", listener, true);
  }, [open]);

  return (
    <>
      <Slot
        style={disabled ? undefined : LONG_PRESS_TARGET_STYLE}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onContextMenu={handleContextMenu}
        onClickCapture={handleClickCapture}
        onKeyDownCapture={() => {
          suppressClickRef.current = false;
        }}
      >
        {children}
      </Slot>
      {hasOpened ? (
        // The menu is portaled, but React still bubbles its events to this
        // component's ancestors, such as a list row that selects on a click or
        // Enter. Clicks and the keys a row acts on stop here. Pointer events go on,
        // since a Radix layer around the row tracks outside presses on the document,
        // and other keys go on to the drawer's and the app's document handlers.
        // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- an event boundary, not a control; its DOM is empty
        <span hidden onClick={stopAtMenu} onKeyDown={stopKeyAtMenu} onKeyUp={stopKeyAtMenu}>
          <DropdownMenu open={open} onOpenChange={handleOpenChange}>
            <DropdownMenuContent
              ref={contentRef}
              // Opens under the finger still holding the target.
              className="select-none"
              mobileTitle={label}
              aria-label={label}
              onPointerDownCapture={() => {
                suppressClickRef.current = false;
              }}
              onClickCapture={handleClickCapture}
              onKeyDownCapture={() => {
                suppressClickRef.current = false;
              }}
            >
              {items}
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      ) : null}
    </>
  );
}

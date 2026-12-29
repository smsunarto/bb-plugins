import { useEffect, useRef, type RefObject } from "react";
import "./sidebar-list.css";
import { styles } from "./sidebar-list-styles";

/** How long the thumb stays after the last scroll event, in ms. */
const IDLE_MS = 800;
/** The shortest thumb, in px, so a long list still shows a grabbable mark. */
const MIN_THUMB = 24;

/**
 * A thin themed scroll thumb drawn over a list's right edge, in
 * place of the native bar (hide it on the scroller), so a classic scrollbar never
 * takes width from the rows. It shows while the list scrolls and while the
 * pointer is over the list, and only when the list overflows. It is a mark,
 * not a control: wheel, trackpad and keyboard scroll the list.
 *
 * Draw it as the scroller's sibling inside a positioned parent: the theme
 * masks the scroller's own box for its edge fades.
 *
 * Sizes are read once per animation frame, after a scroll event or a resize
 * of the scroller or its content; position and size are written as inline
 * styles, so scrolling renders no React.
 */
export function OverlayScrollbar({ scrollRef }: { scrollRef: RefObject<HTMLElement | null> }) {
  const trackRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const scroller = scrollRef.current;
    const track = trackRef.current;
    const thumb = thumbRef.current;
    if (!scroller || !track || !thumb) return;
    const view = scroller.ownerDocument.defaultView;
    if (!view) return;
    let frame = 0;
    let idle = 0;

    const draw = () => {
      frame = 0;
      // Reads first, then writes, in one frame.
      const viewport = scroller.clientHeight;
      const content = scroller.scrollHeight;
      const top = scroller.scrollTop;
      const overflow = content - viewport;
      const overflows = overflow > 1;
      if ((track.dataset.overflow === "true") !== overflows) {
        track.dataset.overflow = String(overflows);
      }
      if (!overflows) {
        // An invisible thumb still contributes its old bounds to ancestor overflow.
        thumb.style.height = "0px";
        thumb.style.transform = "none";
        return;
      }
      const size = Math.max(MIN_THUMB, (viewport * viewport) / content);
      const offset = (Math.min(top, overflow) / overflow) * (viewport - size);
      thumb.style.height = `${size}px`;
      thumb.style.transform = `translateY(${offset}px)`;
    };
    const schedule = () => {
      if (frame === 0) frame = view.requestAnimationFrame(draw);
    };
    const onScroll = () => {
      schedule();
      if (track.dataset.scrolling !== "true") track.dataset.scrolling = "true";
      view.clearTimeout(idle);
      idle = view.setTimeout(() => {
        delete track.dataset.scrolling;
      }, IDLE_MS);
    };

    // jsdom has none; the thumb then draws on scroll alone.
    const resize = view.ResizeObserver ? new view.ResizeObserver(schedule) : null;
    resize?.observe(scroller);
    if (scroller.firstElementChild) resize?.observe(scroller.firstElementChild);
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      resize?.disconnect();
      scroller.removeEventListener("scroll", onScroll);
      view.cancelAnimationFrame(frame);
      view.clearTimeout(idle);
    };
  }, [scrollRef]);

  return (
    <div ref={trackRef} aria-hidden className={styles.scrollbar}>
      <div ref={thumbRef} className={styles["scrollbar-thumb"]} />
    </div>
  );
}

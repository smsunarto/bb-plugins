import { Component, createRef, type ReactNode, type RefObject } from "react";
import {
  DEFAULT_DISCLOSURE_TIMING,
  DISCLOSURE_START_EVENT,
  disclosureTiming,
  type DisclosureTiming,
} from "./disclosure-motion";

/** The fade at a sliding panel's bottom edge. */
const FADE = 16;

/**
 * What names or finds a live row: ids, a virtualizer's index, bb's and the
 * parts' `data-sidebar-*` handles, and a list's own `data-<name>-row` id.
 */
const IDENTITY = /^(id|data-index|data-sidebar-.*|data-[\w-]+-row)$/;

/** Where the list's scroll viewport shows a panel. */
interface PanelView {
  scroller: HTMLElement | null;
  scrollTop: number;
  /**
   * Panel pixels above the line the list shows rows from: the scroller's
   * top edge, or the bottom of the shelf header pinned over the panel.
   */
  hidden: number;
  /** Pixels from that line, or the panel's top, to the scroller's bottom edge. */
  shown: number;
}

function viewPanel(panel: HTMLElement): PanelView {
  let scroller = panel.parentElement;
  while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) {
    scroller = scroller.parentElement;
  }
  const edges = scroller?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight };
  const top = panel.getBoundingClientRect().top;
  const header = panel.previousElementSibling?.getBoundingClientRect().bottom ?? top;
  const line = Math.max(top, edges.top, header);
  return {
    scroller,
    scrollTop: scroller?.scrollTop ?? 0,
    hidden: line - top,
    shown: Math.max(0, edges.bottom - line),
  };
}

/** Shows a panel's rows past its edge again, once its slide is over. */
function unclip({ style }: HTMLElement) {
  style.overflow = "visible";
  style.maskImage = "none";
}

interface SlidingDisclosureProps {
  /**
   * The panel's id. The toggle that folds it names it in `aria-controls`,
   * which is how a closing panel finds where to hand focus back.
   */
  id: string;
  open: boolean;
  /**
   * Slide open on mount (default). A windowed panel mounts as it scrolls
   * into view, which is no fold, so it opts out. A ref is read at mount.
   */
  appear?: boolean | RefObject<boolean>;
  /**
   * Animate this change of `open` (default). False flips it at once, for a
   * fold no click asked for, such as saved folds loading.
   */
  animate?: boolean;
  children?: ReactNode;
}

interface DisclosureSnapshot {
  height: number;
  opacity: string;
  content: HTMLDivElement | null;
  /** Read before the fold commits: a closed panel's layout can clamp the scroll. */
  view: PanelView;
}

/**
 * A panel that slides open and shut, as Linear's sidebar does. `children` are
 * mounted only while it is open. Put it right after the header that folds it.
 *
 * Snapshot before React removes closing rows: retaining their React tree would
 * leave virtualizer measurement refs pointing at indexes the fold just removed.
 * The inert exit copy has no listeners or measurement/navigation identities.
 */
export class SlidingDisclosure extends Component<
  SlidingDisclosureProps,
  unknown,
  DisclosureSnapshot | null
> {
  private panel = createRef<HTMLDivElement>();
  /** The fade, then the slide; both run on one timing. */
  private animations: Animation[] = [];
  private releaseScroll: (() => void) | null = null;
  private reducedMotion: MediaQueryList | null = null;

  override componentDidMount() {
    this.reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    this.reducedMotion.addEventListener("change", this.finish);
    // The outer disclosure reveals newly mounted groups as one panel. Starting
    // inner height animations here would make its measured destination too short.
    const insideDisclosure = this.panel.current?.parentElement?.closest(
      "[data-sidebar-disclosure]",
    );
    const panel = this.panel.current;
    const { appear = true } = this.props;
    const slides = typeof appear === "object" ? appear.current : appear;
    if (panel && this.props.open && slides && !insideDisclosure) {
      this.play({ height: 0, opacity: "0", content: null, view: viewPanel(panel) });
    }
  }

  override getSnapshotBeforeUpdate(previous: SlidingDisclosureProps): DisclosureSnapshot | null {
    const panel = this.panel.current;
    if (!panel || previous.open === this.props.open) return null;
    // A fold no click asked for, or any fold under reduced motion, flips at
    // once: no snapshot, so no exit copy is cloned only to be dropped.
    if (this.props.animate === false || this.isStill(panel)) {
      this.stop();
      // An exit copy is ours to drop; React's own rows are left for its commit.
      if (!previous.open) panel.replaceChildren();
      else this.returnFocus(panel);
      unclip(panel);
      return null;
    }
    const height = panel.getBoundingClientRect().height;
    const view = viewPanel(panel);
    const opacity = previous.open || this.animations.length ? getComputedStyle(panel).opacity : "0";
    const content = this.props.open ? null : panel.cloneNode(true);
    this.stop();
    // Clear a previous exit before React mounts the newly opened rows.
    if (!previous.open) panel.replaceChildren();
    if (!(content instanceof HTMLDivElement)) return { height, opacity, content: null, view };
    content.style.height = "auto";
    unclip(content);
    content.inert = true;
    content.removeAttribute("id");
    for (const element of content.querySelectorAll("*")) {
      for (const attribute of element.getAttributeNames()) {
        if (IDENTITY.test(attribute)) {
          element.removeAttribute(attribute);
        }
      }
    }
    this.returnFocus(panel);
    return { height, opacity, content, view };
  }

  /** Under reduced motion, and in a DOM without Web Animations such as jsdom. */
  private isStill(panel: HTMLDivElement): boolean {
    return this.reducedMotion?.matches === true || typeof panel.animate !== "function";
  }

  /** A closing panel hands keyboard focus back to the toggle that folds it. */
  private returnFocus(panel: HTMLDivElement) {
    if (!panel.contains(panel.ownerDocument.activeElement)) return;
    const id = panel.id.replace(/["\\]/g, "\\$&");
    panel.ownerDocument.querySelector<HTMLElement>(`[aria-controls="${id}"]`)?.focus();
  }

  override componentDidUpdate(
    _previous: SlidingDisclosureProps,
    _state: Readonly<unknown>,
    snapshot: DisclosureSnapshot | null,
  ) {
    if (snapshot) this.play(snapshot);
  }

  override componentWillUnmount() {
    this.stop();
    this.reducedMotion?.removeEventListener("change", this.finish);
  }

  private stop() {
    for (const animation of this.animations) animation.cancel();
    this.animations = [];
    this.releaseScroll?.();
    this.releaseScroll = null;
  }

  private finish = () => {
    this.stop();
    const panel = this.panel.current;
    if (!panel) return;
    unclip(panel);
    if (!this.props.open) panel.replaceChildren();
  };

  /** An opening slide ends: rows past it show, and the fade runs on. */
  private landSlide(slide: Animation) {
    this.releaseScroll?.();
    this.releaseScroll = null;
    const panel = this.panel.current;
    if (this.animations[1] !== slide || !panel) return;
    slide.cancel();
    this.animations = this.animations.slice(0, 1);
    unclip(panel);
  }

  private revealForFocus = () => {
    // Tab can reach a row before the expanding clip reaches it.
    if (this.props.open && this.animations.length) this.finish();
  };

  /**
   * Animates the panel's height from `from` to `destination` alongside the
   * fade. Once the slide lands, the panel's own height takes over: an open
   * panel's rows past the edge are offscreen, and a closed panel is already
   * gone.
   */
  private slide(
    panel: HTMLDivElement,
    {
      from,
      destination,
      runsOn,
      scroller,
      timing,
    }: {
      from: number;
      destination: number;
      /** The group goes on past the slide's end. */
      runsOn: boolean;
      scroller: DisclosureSnapshot["view"]["scroller"];
      timing: DisclosureTiming;
    },
  ) {
    const open = this.props.open;
    const sliding = panel.animate(
      [{ height: `${from}px` }, { height: `${destination}px` }],
      timing,
    );
    this.animations.push(sliding);
    if (!open) return;
    const land = () => this.landSlide(sliding);
    void sliding.finished.then(land, () => {});
    // Scrolling down a group that runs past the edge would reach the
    // slide's end before it lands.
    if (scroller && runsOn) {
      scroller.addEventListener("scroll", land, { passive: true });
      this.releaseScroll = () => scroller.removeEventListener("scroll", land);
    }
  }

  private play(snapshot: DisclosureSnapshot) {
    const panel = this.panel.current;
    if (!panel) return;
    // Reduced motion opens a mounting panel at once (folds never get here).
    if (this.isStill(panel)) {
      this.finish();
      return;
    }
    const open = this.props.open;
    const { scroller, scrollTop, hidden, shown } = snapshot.view;
    let timing = disclosureTiming(panel);
    // A tall group slid across its whole height would move hundreds of pixels
    // a frame. The slide spans only what the list shows, plus the fade, so
    // every fold moves at a shelf's pace and lands offscreen past the edge.
    // Closed from its pinned header, the part scrolled past drops at once
    // while the scroll moves up by as much, so the rows on screen hold still.
    const dropped = !open && scroller ? Math.min(hidden, snapshot.height) : 0;
    const reach = hidden - dropped + shown + FADE;
    const from = Math.min(snapshot.height - dropped, reach);
    // Read once, before the styles below: a read after them would lay the list out again.
    const full = open ? panel.scrollHeight : 0;
    const destination = Math.min(full, reach);
    if (snapshot.content) {
      if (dropped) snapshot.content.style.translate = `0 ${-dropped}px`;
      panel.append(snapshot.content);
    }
    panel.style.overflow = "clip";
    panel.style.maskImage = `linear-gradient(to bottom, #000 calc(100% - ${FADE}px), transparent)`;
    // The fade shares the slide's timing, so the rows' opacity tracks how far
    // the panel has opened, as in Linear.
    const fadeFrames = [{ opacity: snapshot.opacity }, { opacity: open ? 1 : 0 }];
    let fade: Animation;
    try {
      fade = panel.animate(fadeFrames, timing);
    } catch {
      // A theme easing Web Animations rejects, such as a list, falls back to
      // the default fold rather than taking the list down.
      timing = DEFAULT_DISCLOSURE_TIMING;
      fade = panel.animate(fadeFrames, timing);
    }
    this.animations = [fade];
    this.slide(panel, { from, destination, runsOn: destination < full, scroller, timing });
    if (dropped && scroller) scroller.scrollTop = scrollTop - dropped;
    panel.dispatchEvent(
      new CustomEvent<DisclosureTiming>(DISCLOSURE_START_EVENT, { bubbles: true, detail: timing }),
    );
    void fade.finished.then(
      () => {
        if (this.animations[0] === fade) this.finish();
        return undefined;
      },
      () => {},
    );
  }

  override render() {
    return (
      <div
        ref={this.panel}
        id={this.props.id}
        data-sidebar-disclosure=""
        onFocusCapture={this.revealForFocus}
        inert={!this.props.open}
        aria-hidden={!this.props.open}
        style={{ height: this.props.open ? "auto" : 0 }}
      >
        {this.props.open ? this.props.children : null}
      </div>
    );
  }
}

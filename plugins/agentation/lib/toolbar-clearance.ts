/**
 * Keeps the open toolbar off the composers' controls.
 *
 * Its corner, and any spot the user dragged it to, can lie over a composer's action row, where
 * Send is. There the toolbar is drawn above that composer instead. Only the drawing moves, by
 * `translate`: the toolbar's own position, which it saves, stays as the user left it, and it
 * returns there once nothing is in the way.
 *
 * Its settings open on the side of it with more room and scroll in what is there.
 *
 * All of it is one stylesheet in the toolbar's shadow root, so the elements React draws there, and
 * the inline styles it keeps on them, are never written to.
 */
const CONTROLS = "[data-promptbox-action-row], [data-promptbox-submit-action]";
const COMPOSER = "[data-promptbox]";
const TOOLBAR = "agentation-toolbar.bb-agentation-toolbar";
/** Between the toolbar and the composer below it. */
const GAP = 8;
/** The toolbar's own distance from the window's edges. */
const EDGE = 20;
/**
 * A composer can move without changing size or telling anyone: a banner opens above it, a panel
 * beside it is dragged, a popup brings another. Reading a few boxes this often costs less than
 * watching the whole page for all of that, and only while the toolbar is open.
 */
const CHECK_MS = 200;

type Box = Readonly<{ left: number; right: number; top: number; bottom: number }>;
export type Obstacle = Readonly<{ controls: Box; composer: Box }>;

const overlaps = (a: Box, b: Box) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** How far down (negative: up) to draw a toolbar that sits at `home`. */
export function clearanceShift(home: Box, obstacles: readonly Obstacle[]): number {
  const height = home.bottom - home.top;
  let top = home.top;
  // Each step moves up past one composer, so there are at most as many as composers.
  for (let step = 0; step <= obstacles.length; step += 1) {
    const at = { ...home, top, bottom: top + height };
    const hit = obstacles.find(({ controls }) => overlaps(at, controls));
    if (!hit) return top - home.top;
    top = hit.composer.top - GAP - height;
    // A short window has no room above: over the draft, at the top, still leaves Send free.
    if (top < EDGE) return EDGE - home.top;
  }
  return top - home.top;
}

function findToolbar(): HTMLElement | null {
  const root = document.querySelector(TOOLBAR)?.shadowRoot;
  return root?.querySelector<HTMLElement>("[data-agentation-toolbar]") ?? null;
}

function obstacles(): Obstacle[] {
  return [...document.querySelectorAll(CONTROLS)]
    .filter((controls) => controls.checkVisibility({ visibilityProperty: true }))
    .map((controls) => ({
      controls: controls.getBoundingClientRect(),
      composer: (controls.closest(COMPOSER) ?? controls).getBoundingClientRect(),
    }));
}

type Drawing = Readonly<{ shift: number; settings: Readonly<{ below: boolean; room: number }> }>;

function drawingCss({ shift, settings: { below, room } }: Drawing): string {
  const beside = `calc(100% + ${GAP}px)`;
  const edge = below ? "bottom" : "top";
  return `
    [data-agentation-toolbar] { translate: 0 ${shift}px; }
    [data-agentation-settings-panel] {
      top: ${below ? beside : "auto"} !important;
      bottom: ${below ? "auto" : beside} !important;
      box-sizing: border-box;
      max-height: calc(${room}px - env(safe-area-inset-${edge}, 0px));
      overflow-y: auto;
      scrollbar-width: none;
    }
    [data-agentation-settings-panel]::-webkit-scrollbar { display: none; }`;
}

/** Where to draw a toolbar that is now drawn `applied` px below its own position. */
function measure(toolbar: HTMLElement, applied: number): Drawing | null {
  const bar = toolbar.firstElementChild as HTMLElement | null;
  if (!bar || toolbar.style.display === "none") return null;
  const drawn = toolbar.getBoundingClientRect();
  const home = {
    // The bar is narrower than its box, at the right of it. Its own box may be mid-animation.
    left: drawn.right - bar.offsetWidth,
    right: drawn.right,
    top: drawn.top - applied,
    bottom: drawn.bottom - applied,
  };
  // A drag starts from where the toolbar is drawn and sets its position from there on.
  const dragging = toolbar.hasAttribute("data-dragging");
  const shift = dragging ? 0 : clearanceShift(home, obstacles());
  // A gap to the toolbar, and one to the window's edge.
  const above = Math.round(home.top + shift - 2 * GAP);
  const below = Math.round(window.innerHeight - home.bottom - shift - 2 * GAP);
  return { shift, settings: { below: below > above, room: Math.max(above, below) } };
}

/**
 * The page's timers. Agentation's pause button holds back every callback of the window's own, and
 * the toolbar can still be dragged and its settings opened while it does.
 */
function timers(): Pick<Window, "requestAnimationFrame" | "setInterval"> {
  const paused = (
    window as {
      __agentation_freeze?: {
        origRAF: Window["requestAnimationFrame"];
        origSetInterval: Window["setInterval"];
      };
    }
  ).__agentation_freeze;
  return {
    requestAnimationFrame: paused?.origRAF ?? window.requestAnimationFrame.bind(window),
    setInterval: paused?.origSetInterval ?? window.setInterval.bind(window),
  };
}

/** Runs while the toolbar is open. Returns what stops it. */
export function keepToolbarClear(): () => void {
  let watched: HTMLElement | null = null;
  let applied = 0;
  let css = "";
  let frame = 0;
  const sheet = new CSSStyleSheet();

  const letGo = () => {
    observer.disconnect();
    const root = watched?.getRootNode();
    if (root instanceof ShadowRoot)
      root.adoptedStyleSheets = root.adoptedStyleSheets.filter((other) => other !== sheet);
    watched = null;
    applied = 0;
  };

  const check = () => {
    const toolbar = findToolbar();
    // Each new view of the toolbar mounts another one.
    if (toolbar !== watched) {
      letGo();
      watched = toolbar;
      if (toolbar) {
        css = "";
        sheet.replaceSync(css);
        (toolbar.getRootNode() as ShadowRoot).adoptedStyleSheets.push(sheet);
        observer.observe(toolbar, {
          attributes: true,
          attributeFilter: ["style", "data-dragging"],
        });
      }
    }
    // It mounts a moment after it opens.
    if (!toolbar) return checkSoon();
    const drawing = measure(toolbar, applied);
    if (!drawing) return;
    const next = drawingCss(drawing);
    if (next === css) return;
    css = next;
    applied = drawing.shift;
    sheet.replaceSync(css);
  };

  // Everything that moved in a frame is measured once, still before that frame is painted, so a
  // drag never jumps and the toolbar never opens over Send.
  const checkSoon = () => {
    if (frame) return;
    frame = timers().requestAnimationFrame(() => {
      frame = 0;
      check();
    });
  };
  const observer = new MutationObserver(checkSoon);

  checkSoon();
  const timer = timers().setInterval(checkSoon, CHECK_MS);
  window.addEventListener("resize", checkSoon);
  window.visualViewport?.addEventListener("resize", checkSoon);
  return () => {
    cancelAnimationFrame(frame);
    clearInterval(timer);
    window.removeEventListener("resize", checkSoon);
    window.visualViewport?.removeEventListener("resize", checkSoon);
    letGo();
  };
}

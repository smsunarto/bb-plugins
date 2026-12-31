import { describe, expect, it } from "vite-plus/test";
import {
  addSample,
  clampView,
  DOUBLE_TAP_ZOOM,
  dragView,
  FIT_VIEW,
  fitScale,
  MAX_ZOOM,
  NO_OVERSCROLL,
  panBy,
  pinchView,
  placeDragged,
  placeImage,
  project,
  releaseVelocity,
  rubberBand,
  toggleZoom,
  viewAtPlacement,
  wheelZoomFactor,
  zoomAround,
  type Point,
  type View,
} from "./zoomMath";

const pane = { width: 400, height: 250 };
const image = { width: 1600, height: 1000 };

/** The image point (image pixels) shown at pane point `at` under `view`. */
function imagePointAt(view: View, at: Point): Point {
  const placed = placeImage(view, pane, image);
  return { x: (at.x - placed.x) / placed.scale, y: (at.y - placed.y) / placed.scale };
}

describe("view geometry", () => {
  it("fits by containing, and never blows a small image up", () => {
    expect(fitScale(pane, image)).toBe(0.25);
    expect(fitScale(pane, { width: 200, height: 100 })).toBe(1);
    expect(fitScale({ width: 0, height: 0 }, image)).toBe(1);
  });

  it("centres the fitted image and clamps a zoomed one to its edges", () => {
    expect(placeImage(FIT_VIEW, { width: 400, height: 400 }, image)).toEqual({
      scale: 0.25,
      x: 0,
      y: 75,
    });
    expect(placeImage({ zoom: 4, cx: 0, cy: 0 }, pane, image)).toEqual({ scale: 1, x: 0, y: 0 });
    expect(placeImage({ zoom: 4, cx: 1, cy: 1 }, pane, image)).toEqual({
      scale: 1,
      x: -1200,
      y: -750,
    });
  });

  it("keeps the point under the cursor in place while zooming", () => {
    const at = { x: 100, y: 60 };
    const view = zoomAround(FIT_VIEW, 3, at, pane, image);
    expect(view.zoom).toBe(3);
    expect(imagePointAt(view, at).x).toBeCloseTo(imagePointAt(FIT_VIEW, at).x, 6);
    expect(imagePointAt(view, at).y).toBeCloseTo(imagePointAt(FIT_VIEW, at).y, 6);
  });

  it("clamps zoom to 1…MAX_ZOOM and pans only as far as the edges", () => {
    expect(zoomAround(FIT_VIEW, 0.5, { x: 0, y: 0 }, pane, image)).toEqual(FIT_VIEW);
    expect(zoomAround(FIT_VIEW, 1000, { x: 200, y: 125 }, pane, image).zoom).toBe(MAX_ZOOM);
    expect(panBy(FIT_VIEW, 50, 50, pane, image)).toEqual(FIT_VIEW);
    const zoomed = { zoom: 2, cx: 0.5, cy: 0.5 };
    expect(panBy(zoomed, 100, 0, pane, image)).toEqual({ zoom: 2, cx: 0.375, cy: 0.5 });
    expect(panBy(zoomed, 10_000, 0, pane, image).cx).toBeCloseTo(0.25, 9);
    expect(clampView({ zoom: Number.NaN, cx: 9, cy: -9 }, pane, image)).toEqual(FIT_VIEW);
  });

  it("lets a zoomed picture that is still smaller than the pane be dragged, inside the pane", () => {
    // A small diagram in a large full-screen pane: fitted at 1:1, zoomed 2× it still fits.
    const big = { width: 1300, height: 900 };
    const small = { width: 600, height: 300 };
    const zoomed = { zoom: 2, cx: 0.5, cy: 0.5 };
    expect(placeImage(zoomed, big, small)).toEqual({ scale: 2, x: 50, y: 150 });
    const moved = panBy(zoomed, -30, 40, big, small);
    expect(placeImage(moved, big, small)).toEqual({ scale: 2, x: 20, y: 190 });
    // It stops at the pane's edges.
    expect(placeImage(panBy(zoomed, 10_000, -10_000, big, small), big, small)).toEqual({
      scale: 2,
      x: 100,
      y: 0,
    });
    // A wide diagram on a tall phone pane: the short axis moves too, and zooming back to fit recentres it.
    const phone = { width: 390, height: 760 };
    const wide = { width: 900, height: 300 };
    const view = panBy({ zoom: 2, cx: 0.5, cy: 0.5 }, 0, -60, phone, wide);
    expect(placeImage(view, phone, wide).y).toBeCloseTo(380 - 130 - 60, 6);
    expect(placeImage({ ...view, zoom: 1 }, phone, wide).y).toBeCloseTo((760 - 130) / 2, 6);
  });
});

describe("pinchView", () => {
  it("scales by how far the fingers spread, keeping the point between them under them", () => {
    const from = [
      { x: 180, y: 120 },
      { x: 220, y: 120 },
    ] as const;
    const to = [
      { x: 120, y: 120 },
      { x: 280, y: 120 },
    ] as const;
    const view = pinchView(FIT_VIEW, from, to, pane, image);
    expect(view.zoom).toBeCloseTo(4, 9);
    expect(imagePointAt(view, { x: 200, y: 120 }).x).toBeCloseTo(
      imagePointAt(FIT_VIEW, { x: 200, y: 120 }).x,
      6,
    );
  });

  it("pans with the midpoint when the fingers move together", () => {
    const start = { zoom: 3, cx: 0.5, cy: 0.5 };
    const from = [
      { x: 150, y: 100 },
      { x: 250, y: 100 },
    ] as const;
    const to = [
      { x: 110, y: 130 },
      { x: 210, y: 130 },
    ] as const;
    const view = pinchView(start, from, to, pane, image);
    expect(view.zoom).toBeCloseTo(3, 9);
    expect(imagePointAt(view, { x: 160, y: 130 }).x).toBeCloseTo(
      imagePointAt(start, { x: 200, y: 100 }).x,
      6,
    );
    expect(imagePointAt(view, { x: 160, y: 130 }).y).toBeCloseTo(
      imagePointAt(start, { x: 200, y: 100 }).y,
      6,
    );
  });

  it("pinching in past the fitted size stays fitted, and two fingers on one spot change nothing", () => {
    const from = [
      { x: 100, y: 100 },
      { x: 300, y: 100 },
    ] as const;
    const to = [
      { x: 190, y: 100 },
      { x: 210, y: 100 },
    ] as const;
    expect(pinchView(FIT_VIEW, from, to, pane, image)).toEqual(FIT_VIEW);
    const same = [
      { x: 50, y: 50 },
      { x: 50, y: 50 },
    ] as const;
    expect(pinchView(FIT_VIEW, same, same, pane, image)).toEqual(FIT_VIEW);
  });
});

describe("wheelZoomFactor", () => {
  it("zooms in on an upward scroll and out on a downward one, a notch at most one step", () => {
    expect(wheelZoomFactor(-100, 0, 500)).toBeCloseTo(Math.exp(0.5), 9);
    expect(wheelZoomFactor(100, 0, 500)).toBeCloseTo(Math.exp(-0.5), 9);
    expect(wheelZoomFactor(-3, 1, 500)).toBeCloseTo(Math.exp(0.48), 9);
    expect(wheelZoomFactor(-1, 2, 500)).toBeCloseTo(Math.exp(0.5), 9);
    expect(wheelZoomFactor(0, 0, 500)).toBe(1);
  });
});

describe("toggleZoom", () => {
  it("zooms in at the tapped point from the fitted size and back to fit from any zoom", () => {
    const at = { x: 300, y: 80 };
    const view = toggleZoom(FIT_VIEW, at, pane, image);
    expect(view.zoom).toBe(DOUBLE_TAP_ZOOM);
    expect(imagePointAt(view, at).x).toBeCloseTo(imagePointAt(FIT_VIEW, at).x, 6);
    expect(toggleZoom(view, at, pane, image)).toEqual(FIT_VIEW);
  });
});

describe("project", () => {
  it("lands a flick where UIScrollView's deceleration would", () => {
    expect(project(1000)).toBeCloseTo(499, 6);
    expect(project(-500)).toBeCloseTo(-249.5, 6);
    expect(project(0)).toBe(0);
  });
});

describe("rubberBand", () => {
  it("follows nearly 1:1 at first and less the further it goes, never reaching the dimension", () => {
    expect(rubberBand(1, 400)).toBeCloseTo(0.55, 2);
    expect(rubberBand(100, 400)).toBeLessThan(100 * 0.55);
    expect(rubberBand(1e6, 400)).toBeLessThan(400);
    expect(rubberBand(-100, 400)).toBeCloseTo(-rubberBand(100, 400), 9);
  });
});

describe("releaseVelocity", () => {
  it("reads the last 100 ms of samples, so one jittery event doesn't decide it", () => {
    let samples = [{ x: 0, y: 0, t: 0 }];
    for (let t = 16; t <= 160; t += 16) samples = addSample(samples, { x: t * 2, y: -t, t });
    expect(samples.every((sample) => 160 - sample.t <= 100)).toBe(true);
    const velocity = releaseVelocity(samples, 165);
    expect(velocity.x).toBeCloseTo(2000, 6);
    expect(velocity.y).toBeCloseTo(-1000, 6);
  });

  it("is zero after the finger paused before lifting", () => {
    const samples = [
      { x: 0, y: 0, t: 0 },
      { x: 40, y: 0, t: 16 },
    ];
    expect(releaseVelocity(samples, 400)).toEqual({ x: 0, y: 0 });
  });
});

describe("dragView", () => {
  const zoomed: View = { zoom: 2, cx: 0.5, cy: 0.5 };

  it("pans freely inside the edges", () => {
    const moved = dragView(zoomed, NO_OVERSCROLL, -30, 10, pane, image);
    expect(moved.view).toEqual(panBy(zoomed, -30, 10, pane, image));
    expect(moved.over.x).toBeCloseTo(0, 9);
    expect(moved.over.y).toBeCloseTo(0, 9);
  });

  it("puts the drag the edge stops into the overscroll, drawn with resistance", () => {
    // Zoomed 2× the image is 800 px wide in a 400 px pane: 200 px to the left edge.
    const moved = dragView(zoomed, NO_OVERSCROLL, 260, 0, pane, image);
    expect(placeImage(moved.view, pane, image).x).toBeCloseTo(0, 6);
    expect(moved.over.x).toBeCloseTo(60, 6);
    const drawn = placeDragged(moved.view, moved.over, pane, image);
    expect(drawn.x).toBeGreaterThan(0);
    expect(drawn.x).toBeLessThan(60);
  });

  it("leaves no overscroll from the clamp's rounding inside the edges", () => {
    const phone = { width: 390, height: 700 };
    const wide = { width: 1200, height: 800 };
    let moved = { view: { zoom: 2.5, cx: 0.5, cy: 0.5 } as View, over: NO_OVERSCROLL };
    for (let step = 0; step < 5; step++)
      moved = dragView(moved.view, moved.over, 20, 0, phone, wide);
    expect(moved.over).toEqual({ x: 0, y: 0 });
    expect(placeImage(moved.view, phone, wide).x).toBeCloseTo(-192.5, 6);
  });

  it("pays the overscroll off first when the drag comes back", () => {
    const pulled = dragView(zoomed, NO_OVERSCROLL, 260, 0, pane, image);
    const back = dragView(pulled.view, pulled.over, -40, 0, pane, image);
    expect(back.over.x).toBeCloseTo(20, 6);
    expect(back.view).toEqual(pulled.view);
    const past = dragView(back.view, back.over, -50, 0, pane, image);
    expect(past.over.x).toBeCloseTo(0, 6);
    expect(placeImage(past.view, pane, image).x).toBeCloseTo(-30, 6);
  });
});

describe("viewAtPlacement", () => {
  it("recovers the view and raw overscroll of a position past the edges", () => {
    const zoomed: View = { zoom: 2, cx: 0.5, cy: 0.5 };
    const pulled = dragView(zoomed, NO_OVERSCROLL, 260, -30, pane, image);
    const placed = placeImage(pulled.view, pane, image);
    const at = viewAtPlacement(2, placed.x + pulled.over.x, placed.y + pulled.over.y, pane, image);
    expect(at.view.cx).toBeCloseTo(pulled.view.cx, 6);
    expect(at.view.cy).toBeCloseTo(pulled.view.cy, 6);
    expect(at.over.x).toBeCloseTo(pulled.over.x, 6);
    expect(at.over.y).toBeCloseTo(pulled.over.y, 6);
  });
});

import { expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { COLOR_HEX, labelInk, metrics, TEXT_LINE_HEIGHT } =
  await import("../src/app/image-annotator/model.ts");
const { renderAnnotated } = await import("../src/app/image-annotator/marks.ts");
type Shape = import("../src/app/image-annotator/model.ts").Shape;

const IMAGE = { width: 800, height: 600 };
const WHITE = [255, 255, 255];

/** A white image of `size`, the source the burn reads. */
function whiteImage(size = IMAGE): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, size.width, size.height);
  return canvas;
}

function pixel(canvas: HTMLCanvasElement, x: number, y: number): number[] {
  return Array.from(canvas.getContext("2d")!.getImageData(x, y, 1, 1).data.subarray(0, 3));
}

const rgb = (hex: string) =>
  [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));

/** Whether `actual` is `expected` give or take anti-aliasing. */
const near = (actual: number[], expected: number[], tolerance = 24) =>
  actual.every((channel, index) => Math.abs(channel - expected[index]!) <= tolerance);

test("a rectangle is stroked in its colour over a dark halo, its inside left as it was", () => {
  const rect: Shape = {
    id: "r",
    kind: "rect",
    color: "yellow",
    x: 100,
    y: 100,
    width: 300,
    height: 200,
  };
  const out = renderAnnotated(whiteImage(), IMAGE, [rect]);
  const { stroke } = metrics(IMAGE);
  expect(near(pixel(out, 100, 200), rgb(COLOR_HEX.yellow))).toBe(true);
  // Just past the stroke, the halo darkens the image.
  const halo = pixel(out, 100 + stroke / 2 + 1, 200);
  expect(halo.every((channel) => channel < 200)).toBe(true);
  expect(pixel(out, 250, 200)).toEqual(WHITE);
});

test("pins fill their colour, and their numbers take an ink that reads on it", () => {
  const pins: Shape[] = [
    { id: "a", kind: "pin", color: "yellow", x: 100, y: 100, comment: "" },
    { id: "b", kind: "pin", color: "blue", x: 300, y: 100, comment: "" },
  ];
  const out = renderAnnotated(whiteImage(), IMAGE, pins);
  const { pinRadius } = metrics(IMAGE);
  // Beside the number, inside the ring.
  expect(near(pixel(out, 100 - pinRadius * 0.7, 100), rgb(COLOR_HEX.yellow))).toBe(true);
  expect(near(pixel(out, 300 - pinRadius * 0.7, 100), rgb(COLOR_HEX.blue))).toBe(true);
  expect(labelInk("yellow")).not.toBe(labelInk("blue"));
});

test("text wraps at the image's edge onto a second line", () => {
  const { fontSize } = metrics(IMAGE);
  const text: Shape = {
    id: "t",
    kind: "text",
    color: "red",
    x: IMAGE.width - fontSize * 6,
    y: 50,
    text: "one two three four",
  };
  const out = renderAnnotated(whiteImage(), IMAGE, [text]);
  const lineHeight = fontSize * TEXT_LINE_HEIGHT;
  const inked = (top: number) => {
    for (let y = Math.round(top); y < top + lineHeight; y += 1)
      for (let x = text.x; x < IMAGE.width; x += 1)
        if (near(pixel(out, x, y), rgb(COLOR_HEX.red), 40)) return true;
    return false;
  };
  expect(inked(50)).toBe(true);
  expect(inked(50 + lineHeight)).toBe(true);
});

test("nothing to draw leaves the image as it was", () => {
  const out = renderAnnotated(whiteImage(), IMAGE, []);
  for (const [x, y] of [
    [0, 0],
    [400, 300],
    [799, 599],
  ] as const)
    expect(pixel(out, x, y)).toEqual(WHITE);
});

test("rectangles, then text, then pins: a pin on a rectangle's edge shows on top", () => {
  const shapes: Shape[] = [
    { id: "p", kind: "pin", color: "blue", x: 100, y: 200, comment: "" },
    { id: "r", kind: "rect", color: "yellow", x: 100, y: 100, width: 300, height: 200 },
  ];
  const out = renderAnnotated(whiteImage(), IMAGE, shapes);
  const { pinRadius } = metrics(IMAGE);
  expect(near(pixel(out, 100, 200 - pinRadius * 0.7), rgb(COLOR_HEX.blue))).toBe(true);
});

test("a huge image is burned smaller, within what every browser can encode", () => {
  const huge = { width: 8000, height: 6000 };
  const out = renderAnnotated(whiteImage({ width: 8, height: 6 }), huge, []);
  expect(out.width * out.height).toBeLessThanOrEqual(16_000_000);
  expect(out.width / out.height).toBeCloseTo(8000 / 6000, 2);
});

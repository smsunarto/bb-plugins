// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { diagramPicture } from "./diagramPicture";

// jsdom has no canvas and decodes no images.
const canvases: HTMLCanvasElement[] = [];
const context = { fillRect: vi.fn(), drawImage: vi.fn() };

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
    this: HTMLCanvasElement,
  ) {
    canvases.push(this);
    return context as never;
  });
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,AA");
  HTMLImageElement.prototype.decode = async () => {};
});
afterEach(() => {
  canvases.length = 0;
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLImageElement.prototype, "decode");
});

/** A drawing shown at `width` × `height`. */
function drawing(width: number, height: number): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.getBoundingClientRect = () => new DOMRect(100, 50, width, height);
  return svg;
}

it("draws the whole diagram at twice its size, says where it is on screen, and frees the canvas", async () => {
  const picture = await diagramPicture(drawing(200, 100), { width: 400, height: 200 }, "#111");
  expect(picture).toEqual({
    src: "data:image/png;base64,AA",
    size: { width: 896, height: 496 },
    from: { x: 88, y: 38, width: 224, height: 124 },
  });
  expect(context.fillRect).toHaveBeenCalledWith(0, 0, 896, 496);
  expect(canvases.map(({ width, height }) => [width, height])).toEqual([[0, 0]]);
});

it.each([
  ["drawn", drawing(200, 0), { width: 400, height: 0 }],
  ["shown", drawing(0, 0), { width: 400, height: 200 }],
])("refuses a diagram %s with no size", async (_, svg, size) => {
  await expect(diagramPicture(svg, size, "#111")).rejects.toThrow("no size");
});

import { useEffect, useRef, type RefObject } from "react";
import type { Point, Shape, Size } from "./model.ts";

/** The crop's shape: wide, as a phone's text box above its keyboard is. */
const ASPECT = 2.4;
/** The crop's width in device pixels, enough for a phone's full width at 3×. */
const OUTPUT_WIDTH = 1200;

/** The part of the image around `at` the crop shows, in image pixels, kept inside the image. */
export function cropAround(at: Point, image: Size): Point & Size {
  const width = Math.min(image.width, Math.max(160, image.width * 0.35));
  const height = Math.min(image.height, width / ASPECT);
  const x = Math.min(Math.max(at.x - width / 2, 0), image.width - width);
  const y = Math.min(Math.max(at.y - height / 2, 0), image.height - height);
  return { x, y, width, height };
}

/**
 * The image around a mark, with the marks drawn as the agent will see them, so a phone's
 * full-screen text box still shows what the comment is about. The canvas renderer loads with the
 * editor, so it is already there; until the crop is drawn the box holds its space.
 */
export function MarkPreview({
  source,
  image,
  shapes,
  at,
}: {
  source: Blob;
  image: Size;
  shapes: readonly Shape[];
  at: Point;
}) {
  const host = useRef<HTMLDivElement>(null);
  const { x, y } = at;
  useEffect(() => {
    const drawing = { current: true };
    void drawCrop(host, source, image, shapes, { x, y }, drawing);
    return () => {
      drawing.current = false;
    };
  }, [source, image, shapes, x, y]);
  return (
    <div
      ref={host}
      className="aspect-[12/5] max-h-full w-full overflow-hidden rounded-md bg-muted"
    />
  );
}

/** Draws the crop around `at` into `host`, unless `drawing` turned false meanwhile. */
async function drawCrop(
  host: RefObject<HTMLDivElement | null>,
  source: Blob,
  image: Size,
  shapes: readonly Shape[],
  at: Point,
  drawing: { current: boolean },
): Promise<void> {
  const [{ renderRegion }, bitmap] = await Promise.all([
    import("./marks.ts"),
    createImageBitmap(source),
  ]);
  try {
    if (!drawing.current || !host.current) return;
    const region = cropAround(at, image);
    const canvas = renderRegion(
      bitmap,
      image,
      shapes,
      region,
      Math.min(3, OUTPUT_WIDTH / region.width),
    );
    // Konva sizes and places its canvases inline; the crop instead fills its box, scaled down
    // whole when the keyboard leaves less room.
    canvas.style.cssText = "";
    canvas.className = "block size-full object-contain";
    canvas.setAttribute("aria-hidden", "true");
    host.current.replaceChildren(canvas);
  } finally {
    bitmap.close();
  }
}

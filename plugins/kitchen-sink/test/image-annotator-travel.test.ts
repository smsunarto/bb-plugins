import { expect, test } from "vite-plus/test";
import { containRect, transformOnto } from "../src/app/image-annotator/travel.ts";

test("a picture shown whole sits centred in its box", () => {
  // A 2:1 picture in a square box: full width, centred vertically.
  expect(
    containRect({ x: 10, y: 20, width: 200, height: 200 }, { width: 400, height: 200 }),
  ).toEqual({ x: 10, y: 70, width: 200, height: 100 });
  // An unknown size keeps the box.
  expect(containRect({ x: 1, y: 2, width: 3, height: 4 }, { width: 0, height: 0 })).toEqual({
    x: 1,
    y: 2,
    width: 3,
    height: 4,
  });
});

test("the travel's transform draws the image laid out at one place over another", () => {
  expect(
    transformOnto(
      { x: 100, y: 50, width: 400, height: 200 },
      { x: 10, y: 20, width: 100, height: 50 },
    ),
  ).toBe("translate(-90px, -30px) scale(0.25, 0.25)");
});

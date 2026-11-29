import { expect, test } from "bun:test";
import {
  COLOR_HEX,
  labelInk,
  metrics,
  type Measure,
  type Shape,
} from "../src/app/image-annotator/model.ts";
import { drawAnnotations } from "../src/app/image-annotator/render-png.ts";

/** A 2D context that records what was drawn with which paint, in order. */
function recordingContext() {
  const drawn: { op: string; args: unknown[]; fill: string; stroke: string; alpha: number }[] = [];
  const state = { fillStyle: "", strokeStyle: "", globalAlpha: 1, lineWidth: 1, font: "" };
  const saved: (typeof state)[] = [];
  const record =
    (op: string) =>
    (...args: unknown[]) =>
      drawn.push({
        op,
        args,
        fill: state.fillStyle,
        stroke: state.strokeStyle,
        alpha: state.globalAlpha,
      });
  const context = new Proxy(state as Record<string, unknown>, {
    get(target, key: string) {
      if (key in target) return target[key];
      if (key === "save") return () => saved.push({ ...state });
      if (key === "restore") return () => Object.assign(state, saved.pop());
      return record(key);
    },
    set(target, key: string, value) {
      target[key] = value;
      return true;
    },
  });
  return { context: context as unknown as CanvasRenderingContext2D, drawn };
}

const IMAGE = { width: 800, height: 600 };
const measure: Measure = (text, fontSize) => [...text].length * fontSize * 0.5;

test("a rectangle is stroked in its colour over a dark halo, where the editor drew it", () => {
  const { context, drawn } = recordingContext();
  const rect: Shape = {
    id: "r",
    kind: "rect",
    color: "yellow",
    x: 10,
    y: 20,
    width: 30,
    height: 40,
  };
  drawAnnotations(context, [rect], IMAGE, measure);
  const strokes = drawn.filter(({ op }) => op === "strokeRect");
  expect(strokes.map(({ args }) => args)).toEqual([
    [10, 20, 30, 40],
    [10, 20, 30, 40],
  ]);
  expect(strokes[0]).toMatchObject({ stroke: "#000000", alpha: 0.5 });
  expect(strokes[1]).toMatchObject({ stroke: COLOR_HEX.yellow, alpha: 1 });
});

test("pins carry their number in an ink that reads on their colour", () => {
  const { context, drawn } = recordingContext();
  const pins: Shape[] = [
    { id: "a", kind: "pin", color: "yellow", x: 100, y: 100, comment: "" },
    { id: "b", kind: "pin", color: "blue", x: 200, y: 100, comment: "" },
  ];
  drawAnnotations(context, pins, IMAGE, measure);
  const labels = drawn.filter(({ op }) => op === "fillText");
  expect(labels.map(({ args, fill }) => [args[0], fill])).toEqual([
    ["1", labelInk("yellow")],
    ["2", labelInk("blue")],
  ]);
  expect(labelInk("yellow")).not.toBe(labelInk("blue"));
  expect(drawn.filter(({ op }) => op === "fill").map(({ fill }) => fill)).toEqual([
    COLOR_HEX.yellow,
    COLOR_HEX.blue,
  ]);
});

test("text wraps at the image's edge, line by line, each over a halo", () => {
  const { context, drawn } = recordingContext();
  const { fontSize } = metrics(IMAGE);
  const text: Shape = {
    id: "t",
    kind: "text",
    color: "red",
    x: IMAGE.width - fontSize * 6,
    y: 50,
    text: "one two three four",
  };
  drawAnnotations(context, [text], IMAGE, measure);
  const fills = drawn.filter(({ op }) => op === "fillText");
  const halos = drawn.filter(({ op }) => op === "strokeText");
  expect(fills.length).toBeGreaterThan(1);
  expect(halos.map(({ args }) => args[0])).toEqual(fills.map(({ args }) => args[0]));
  expect(fills.map(({ args }) => args[0]).join(" ")).toBe("one two three four");
  for (const { args } of fills)
    expect(measure(args[0] as string, fontSize)).toBeLessThanOrEqual(fontSize * 6);
  const ys = fills.map(({ args }) => args[2] as number);
  expect(ys).toEqual([...ys].sort((a, b) => a - b));
  expect(fills.every(({ fill }) => fill === COLOR_HEX.red)).toBe(true);
});

test("nothing to draw draws nothing", () => {
  const { context, drawn } = recordingContext();
  drawAnnotations(context, [], IMAGE, measure);
  expect(drawn).toEqual([]);
});

test("the PNG draws rectangles, then text, then pins, as the editor stacks them", () => {
  const { context, drawn } = recordingContext();
  const shapes: Shape[] = [
    { id: "p", kind: "pin", color: "blue", x: 100, y: 100, comment: "" },
    { id: "t", kind: "text", color: "green", x: 10, y: 10, text: "Hi" },
    { id: "r", kind: "rect", color: "yellow", x: 80, y: 80, width: 60, height: 60 },
  ];
  drawAnnotations(context, shapes, IMAGE, measure);
  const rect = drawn.findIndex(({ op }) => op === "strokeRect");
  const text = drawn.findIndex(({ op, args }) => op === "fillText" && args[0] === "Hi");
  const pin = drawn.findIndex(({ op }) => op === "arc");
  expect(rect).toBeGreaterThanOrEqual(0);
  expect(rect).toBeLessThan(text);
  expect(text).toBeLessThan(pin);
});

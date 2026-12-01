import { afterEach, beforeAll, expect, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { arrive } = await import("../src/app/image-annotator/travel.ts");

/** A Web Animation stand-in whose flight ends when the test says so. jsdom has no `animate`. */
type Flight = { land: () => void };
const flights: Flight[] = [];

beforeAll(() => {
  HTMLElement.prototype.animate = function animate() {
    const animation = { onfinish: null as (() => void) | null, cancel() {} };
    flights.push({ land: () => animation.onfinish?.() });
    return animation as unknown as Animation;
  };
});

afterEach(() => {
  flights.length = 0;
  document.body.replaceChildren();
});

const ghost = () => document.querySelector("[data-annotator-ghost]");
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));

function setUp() {
  const host = document.createElement("div");
  const editor = document.createElement("div");
  const stage = document.createElement("div");
  stage.getBoundingClientRect = () => ({ x: 0, y: 0, width: 300, height: 200 }) as DOMRect;
  editor.append(stage);
  host.append(editor);
  document.body.append(host);
  const from = { x: 10, y: 10, width: 30, height: 20 };
  return { host, editor, stage, from };
}

/** The stage's own picture, as the lazy stage mounts it, decoding when `decoded` settles. */
function picture(decoded: Promise<void>): HTMLImageElement {
  const image = document.createElement("img");
  image.decode = () => decoded;
  return image;
}

test("the landed copy stays over the stage until the stage's own picture mounts and decodes", async () => {
  const { host, editor, stage, from } = setUp();
  arrive({ host, src: "blob:picture", from, stage, editor });
  expect(ghost()).not.toBeNull();

  flights[0]?.land();
  await frame();
  // The lazy stage has not mounted its picture yet: removing the copy now would flash it empty.
  expect(ghost()).not.toBeNull();

  let decode = () => {};
  stage.append(picture(new Promise<void>((resolve) => (decode = resolve))));
  await frame();
  expect(ghost()).not.toBeNull();

  decode();
  await frame();
  await frame();
  expect(ghost()).toBeNull();
});

test("cancelling while the copy waits on the stage removes it at once", async () => {
  const { host, editor, stage, from } = setUp();
  const cancel = arrive({ host, src: "blob:picture", from, stage, editor });
  flights[0]?.land();
  await frame();
  expect(ghost()).not.toBeNull();
  cancel();
  expect(ghost()).toBeNull();
});

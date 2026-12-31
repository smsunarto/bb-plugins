import { afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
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

test("a slow stage keeps the copy for as long as it loads", async () => {
  vi.useFakeTimers();
  try {
    const { host, editor, stage, from } = setUp();
    arrive({ host, src: "blob:picture", from, stage, editor });
    flights[0]?.land();
    // Longer than any fixed wait would allow: the copy is the only picture until the stage's arrives.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ghost()).not.toBeNull();
    stage.append(picture(Promise.resolve()));
    await vi.advanceTimersByTimeAsync(50);
    expect(ghost()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("a stage that shows an error, or a picture that fails to decode, releases the copy", async () => {
  const failed = setUp();
  arrive({ ...failed, src: "blob:picture" });
  flights[0]?.land();
  await frame();
  const alert = document.createElement("div");
  alert.setAttribute("role", "alert");
  failed.stage.append(alert);
  await frame();
  expect(ghost()).toBeNull();

  document.body.replaceChildren();
  flights.length = 0;
  const broken = setUp();
  arrive({ ...broken, src: "blob:picture" });
  flights[0]?.land();
  const unreadable = document.createElement("img");
  unreadable.decode = () => Promise.reject(new Error("decode failed"));
  broken.stage.append(unreadable);
  await frame();
  await frame();
  expect(ghost()).toBeNull();
});

test("a stage replaced before it settles releases the copy, which covers the old stage's place", async () => {
  const { host, editor, stage, from } = setUp();
  arrive({ host, src: "blob:picture", from, stage, editor });
  flights[0]?.land();
  await frame();
  expect(ghost()).not.toBeNull();
  // The editor switches layout while the stage is still loading: a new stage box replaces the old.
  const replacement = document.createElement("div");
  stage.replaceWith(replacement);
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

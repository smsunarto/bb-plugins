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

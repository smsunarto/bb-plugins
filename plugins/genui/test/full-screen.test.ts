/**
 * What opens full screen in a real browser: the picture fills the screen, and the chat behind it
 * is as it was after. The recordings are plain green, so what was painted can be measured.
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { installDom } from "@bb-plugins/testing";
import { browserFixture } from "@bb-plugins/testing/browser";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, expect, it } from "vite-plus/test";
import { pageCss } from "@bb-plugins/testing/page-css";
import { videoPlayerResponse } from "@bb-plugins/video-player";

installDom();
const ROOT = resolve(import.meta.dirname, "../../..");
const RECORDINGS = { wide: [640, 360], square: [360, 360], tall: [360, 640] } as const;
type Recording = keyof typeof RECORDINGS;
const SCREENS = {
  wide: [1727, 1117],
  tall: [800, 1400],
  phone: [390, 844],
  sideways: [844, 390],
  /** The shape of the wide recording, whose picture then reaches the corners. */
  same: [1280, 720],
} as const;
type Screen = keyof typeof SCREENS;
type Box = { x: number; y: number; width: number; height: number };

let browser: Browser;
let page: Page;
let sharedPage: Page | null = null;
let pageIsTemp = false;
let script: string;
let css: string;
let player: string;

beforeAll(async () => {
  const response = await videoPlayerResponse(new Request("http://genui.test/video-player.js"));
  player = await response.text();
  const fixture = await browserFixture(resolve(import.meta.dirname, "full-screen-page.tsx"), {
    define: { __BB_PLUGIN_ID__: '"genui"', "process.env.NODE_ENV": '"test"' },
  });
  script = fixture.script;
  // The classes a block takes in full screen are in its source, not in what it first draws.
  const classes = document.createElement("i");
  classes.className = ["plugins/genui/src/app", "packages/ui/src"]
    .flatMap((dir) =>
      readdirSync(resolve(ROOT, dir), { recursive: true, encoding: "utf8" }).map((name) =>
        resolve(ROOT, dir, name),
      ),
    )
    .filter((path) => /(?<!\.test)\.tsx$/u.test(path))
    .flatMap((path) => readFileSync(path, "utf8").split(/[\s"'`]+/u))
    .join(" ");
  css = `@layer theme, base, components, utilities;
    @layer utilities { .bg-surface-recessed { background-color: #555 } .bg-background { background-color: #222 } }
    ${await pageCss(classes.outerHTML)} ${fixture.css} body { margin: 0; background: #222 }`;
  browser = await chromium.launch();
}, 60_000);
afterEach(async () => {
  if (pageIsTemp) {
    await page?.close();
    pageIsTemp = false;
  } else if (sharedPage) {
    await sharedPage
      .evaluate(() => {
        if (document.fullscreenElement) return document.exitFullscreen();
      })
      .catch(() => {});
  }
});
afterAll(() => browser?.close());

type Setup = { screen?: Screen; player?: boolean; before?: () => void; fresh?: boolean };
async function routePage(target: Page, withPlayer: boolean) {
  await target.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/")
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><style>${css}</style><script src="/page.js"></script>`,
      });
    if (path === "/page.js") return route.fulfill({ contentType: "text/javascript", body: script });
    if (path.endsWith("/video-player.js") && withPlayer)
      return route.fulfill({ contentType: "text/javascript", body: player });
    if (path.endsWith(".webm"))
      return route.fulfill({
        contentType: "video/webm",
        body: readFileSync(resolve(import.meta.dirname, `recordings${path}`)),
      });
    return route.fulfill({ status: 404 });
  });
}

/** Draws a block near the end of a chat scrolled to its end, and waits for its recording. */
async function open(
  block: Parameters<Window["mountBlock"]>[0],
  props: Parameters<Window["mountBlock"]>[1],
  setup: Setup = {},
) {
  const [width, height] = SCREENS[setup.screen ?? "wide"];
  const reusable = setup.player !== false && !setup.before && !setup.fresh;
  if (reusable) {
    if (!sharedPage) {
      sharedPage = await browser.newPage({ viewport: { width, height } });
      await routePage(sharedPage, true);
      await sharedPage.goto("http://genui.test/");
    } else {
      await sharedPage.setViewportSize({ width, height });
      await sharedPage.evaluate(() => {
        for (const el of document.querySelectorAll("style[data-test-hide-controls]")) el.remove();
      });
    }
    page = sharedPage;
    pageIsTemp = false;
  } else {
    page = await browser.newPage({ viewport: { width, height } });
    pageIsTemp = true;
    await routePage(page, setup.player !== false);
    if (setup.before) await page.addInitScript(setup.before);
    await page.goto("http://genui.test/");
  }
  await page.evaluate(([name, input]) => window.mountBlock(name, JSON.parse(input)), [
    block,
    JSON.stringify(props),
  ] as const);
  await page.waitForFunction(() => {
    const videos = [...document.querySelectorAll("video")];
    const shown = videos.length > 0 || document.querySelector("iframe") !== null;
    return shown && videos.every((video) => video.readyState >= 2 && !video.seeking);
  });
  await settled();
  await page.evaluate(() => document.querySelector("#chat")!.scrollTo(0, 1e6));
}
const video = async (recording: Recording, setup?: Setup) => {
  await open("Video", { src: `${recording}.webm` }, setup);
  await shapedInline(recording);
};
const review = async (recording: Recording, setup?: Setup) => {
  await open(
    "VideoReview",
    {
      scenes: [
        {
          name: "One",
          before: `${recording}.webm`,
          after: `${recording}.webm`,
          fps: 1,
          markers: [],
        },
      ],
      mode: "before",
    },
    setup,
  );
  await shapedInline(recording);
};

/**
 * Waits until the chat shows a recording as wide as the text, in its own shape and at most 32rem
 * high, which fails if it never does. Then scrolls to the end again.
 */
async function shapedInline(recording: Recording) {
  await page.waitForFunction(
    ([w, h]) => {
      const box = document.querySelector("video")!.getBoundingClientRect();
      return Math.abs(box.height - Math.min(512, (box.width * h) / w)) < 1;
    },
    RECORDINGS[recording],
    { timeout: 10_000 },
  );
  await settled();
  await page.evaluate(() => document.querySelector("#chat")!.scrollTo(0, 1e6));
}

/** Waits until layout has been the same for a few frames. */
const settled = () =>
  page.evaluate(async () => {
    let last = "";
    for (let same = 0; same < 3;) {
      await new Promise(requestAnimationFrame);
      const boxes = [...document.querySelectorAll("video, section, dialog, iframe")].map(
        (element) => JSON.stringify(element.getBoundingClientRect()),
      );
      const now = boxes.join() + document.fullscreenElement?.localName;
      same = now === last ? same + 1 : 0;
      last = now;
    }
  });
/** Where the chat is scrolled to, and where it shows the block. */
const chat = () =>
  page.evaluate(() => {
    const block = document.querySelector("video, iframe")!.getBoundingClientRect();
    const scroll = document.querySelector("#chat")!;
    return { scrolled: scroll.scrollTop, height: scroll.scrollHeight, block: block.toJSON() };
  });

/** The box of what is green on the screen once the controls that shade it are gone, and the color at `point`. */
async function painted(point = { x: 0, y: 0 }) {
  await page.evaluate(() => {
    for (const root of [document.head, document.querySelector("video-skin")?.shadowRoot]) {
      const style = document.createElement("style");
      style.setAttribute("data-test-hide-controls", "");
      style.textContent =
        "media-controls, video::-webkit-media-controls { display: none !important }";
      root?.append(style);
    }
  });
  const shot = (await page.screenshot()).toString("base64");
  return page.evaluate(
    async ({ data, point }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, image.width, image.height).data;
      let [left, top, right, bottom] = [image.width, image.height, 0, 0];
      for (let y = 0; y < image.height; y++)
        for (let x = 0; x < image.width; x++) {
          const at = (y * image.width + x) * 4;
          if (pixels[at + 1]! < pixels[at]! + 60 || pixels[at + 1]! < pixels[at + 2]! + 60)
            continue;
          left = Math.min(left, x);
          right = Math.max(right, x + 1);
          top = Math.min(top, y);
          bottom = Math.max(bottom, y + 1);
        }
      const box = { x: left, y: top, width: right - left, height: bottom - top };
      return { box, color: [...context.getImageData(point.x, point.y, 1, 1).data] };
    },
    { data: shot, point },
  );
}
/** The largest box of the recording's shape in the middle of `area`. */
function fitted(recording: Recording, area: Box): Box {
  const [w, h] = RECORDINGS[recording];
  const scale = Math.min(area.width / w, area.height / h);
  const [width, height] = [w * scale, h * scale];
  return {
    x: area.x + (area.width - width) / 2,
    y: area.y + (area.height - height) / 2,
    width,
    height,
  };
}
const screenBox = (screen: Screen): Box => {
  const [width, height] = SCREENS[screen];
  return { x: 0, y: 0, width, height };
};
function expectBox(actual: Box, wanted: Box) {
  for (const side of ["x", "y", "width", "height"] as const)
    expect(
      Math.abs(actual[side] - wanted[side]),
      `${side} of ${JSON.stringify(actual)}`,
    ).toBeLessThan(2);
}
const BLACK = [0, 0, 0, 255];
/** The picture is as large as the screen allows, with black where it does not reach. */
async function expectFills(recording: Recording, screen: Screen) {
  const { box, color } = await painted();
  const wanted = fitted(recording, screenBox(screen));
  expectBox(box, wanted);
  // A rounded corner would show what is behind it, and a picture in the corner is green itself.
  if (wanted.x > 1 || wanted.y > 1) expect(color).toEqual(BLACK);
  else expect(color[1]).toBeGreaterThan(150);
}
async function leave() {
  await page.evaluate(() => document.exitFullscreen());
  await settled();
}
/** What a phone's cutout and home indicator cover when it lies on its side. */
async function sidewaysInsets() {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", {
    insets: { top: 0, right: 59, bottom: 21, left: 59 },
  });
}
const pressFullScreen = async () => {
  await page.hover("video");
  await page.locator("media-fullscreen-button").click();
  await settled();
};

// Representative aspect-ratio / screen pairs covering pillarbox, letterbox, square, phone, and exact-fit.
const cases: [Recording, Screen][] = [
  ["wide", "wide"],
  ["tall", "wide"],
  ["square", "tall"],
  ["wide", "phone"],
  ["tall", "phone"],
  ["wide", "same"],
];
for (const [recording, screen] of cases)
  it(`a ${recording} video fills a ${screen} screen, and the chat is as it was after`, async () => {
    await video(recording, { screen });
    const before = await chat();
    expect(before.scrolled).toBeGreaterThan(100);
    await pressFullScreen();
    await expectFills(recording, screen);
    await leave();
    expect(await chat()).toEqual(before);
  }, 30_000);

for (const [recording, screen] of [
  ["wide", "wide"],
  ["wide", "same"],
] as [Recording, Screen][])
  it(`a ${recording} video without our player fills a ${screen} screen, and the chat is as it was after`, async () => {
    await video(recording, { screen, player: false });
    const before = await chat();
    await page.evaluate(() => document.querySelector("video")!.requestFullscreen());
    await settled();
    await expectFills(recording, screen);
    await leave();
    expect(await chat()).toEqual(before);
  }, 30_000);

it("styles the player's full screen once, however often React attaches it", async () => {
  await video("wide");
  const styles = await page.evaluate(() =>
    [...document.querySelector("video-skin")!.shadowRoot!.querySelectorAll("style")].filter(
      (style) => style.textContent.includes(":fullscreen"),
    ),
  );
  expect(styles).toHaveLength(1);
}, 30_000);

it("hands the video to the phone's own full screen where a page has none", async () => {
  await video("wide", {
    screen: "phone",
    before: () => {
      for (const name of ["fullscreenEnabled", "webkitFullscreenEnabled"])
        Object.defineProperty(Document.prototype, name, { get: () => false });
      Object.assign(HTMLVideoElement.prototype, {
        webkitSetPresentationMode(this: HTMLVideoElement, mode: string) {
          this.dataset.mode = mode;
        },
      });
    },
  });
  const before = await chat();
  await pressFullScreen();
  expect(await page.getAttribute("video", "data-mode")).toBe("fullscreen");
  // The system draws the video: the page stays as it is.
  expect(await chat()).toEqual(before);
}, 30_000);

it("keeps the controls inside a phone's safe areas in full screen, and hides them", async () => {
  await video("tall", { screen: "phone", fresh: true });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", {
    insets: { top: 59, right: 10, bottom: 34, left: 20 },
  });
  const bars = () =>
    page.evaluate(() => {
      const root = document.querySelector("video-skin")!.shadowRoot!;
      return ["primary", "secondary"].map((name) => {
        const bar = root.querySelector(`.video-controls-${name}`)!;
        return bar.getBoundingClientRect().toJSON() as DOMRectReadOnly;
      });
    });
  const inline = await bars();
  await pressFullScreen();
  await page.mouse.move(195, 400);
  const [bottom, top] = await bars();
  const [width, height] = SCREENS.phone;
  expect(bottom.bottom).toBeLessThanOrEqual(height - 34);
  expect(bottom.bottom).toBeGreaterThan(height - 34 - 20);
  expect(bottom.left).toBeGreaterThanOrEqual(20);
  expect(bottom.right).toBeLessThanOrEqual(width - 10);
  expect(top.top).toBeGreaterThanOrEqual(59);
  expect(top.right).toBeLessThanOrEqual(width - 10);

  await page.evaluate(() => {
    const element = document.querySelector("video")!;
    element.muted = true;
    return element.play();
  });
  await page.waitForFunction(
    () => {
      const root = document.querySelector("video-skin")!.shadowRoot!;
      return getComputedStyle(root.querySelector(".video-controls-primary")!).opacity === "0";
    },
    undefined,
    { timeout: 10_000 },
  );
  await page.evaluate(() => document.querySelector("video")!.pause());
  await leave();
  await page.hover("video");
  const expectedInline = inline.map(({ left, right, top: y }) => [left, right, y]);
  await page.waitForFunction(
    (wanted) => {
      const root = document.querySelector("video-skin")!.shadowRoot!;
      const actual = ["primary", "secondary"].map((name) => {
        const { left, right, top } = root
          .querySelector(`.video-controls-${name}`)!
          .getBoundingClientRect();
        return [left, right, top];
      });
      return JSON.stringify(actual) === JSON.stringify(wanted);
    },
    expectedInline,
    { timeout: 5_000 },
  );
}, 30_000);

it("keeps the controls clear of a sideways phone's cutout in full screen", async () => {
  await video("wide", { screen: "sideways", fresh: true });
  await sidewaysInsets();
  await pressFullScreen();
  const bar = await page.evaluate(() => {
    const root = document.querySelector("video-skin")!.shadowRoot!;
    const box = root.querySelector(".video-controls-content")!.getBoundingClientRect();
    return box.toJSON() as DOMRectReadOnly;
  });
  const [width, height] = SCREENS.sideways;
  expect(bar.left).toBeGreaterThanOrEqual(59);
  expect(bar.right).toBeLessThanOrEqual(width - 59);
  expect(bar.bottom).toBeLessThanOrEqual(height - 21);
  expect(bar.bottom).toBeGreaterThan(height - 21 - 20);
}, 30_000);

const refuseFullScreen = () => {
  Element.prototype.requestFullscreen = () => Promise.reject(new TypeError("Not supported"));
};
for (const [how, before, recording] of [
  ["the browser's", undefined, "wide"],
  ["the browser's", undefined, "tall"],
  ["our own", refuseFullScreen, "wide"],
  ["our own", refuseFullScreen, "square"],
] as const)
  it(`a ${recording} review fills ${how} full screen, and the chat is as it was after`, async () => {
    await review(recording, { before });
    const inline = await chat();
    expect(inline.scrolled).toBeGreaterThan(100);
    await page.getByLabel("Enter fullscreen").click();
    await settled();
    const stage = await page.evaluate(() => {
      const area = document.querySelector("video")!.parentElement!;
      const { borderRadius } = getComputedStyle(area);
      const { x, y, width, height } = area.getBoundingClientRect();
      return { borderRadius, box: { x, y, width, height } };
    });
    // The room between the review's title and its controls.
    expect(stage.box.width).toBeGreaterThan(1700);
    expect(stage.box.height).toBeGreaterThan(1000);
    expect(stage.borderRadius).toBe("0px");
    // Each layer has its own background where the picture does not reach.
    const besidePicture = { x: Math.ceil(stage.box.x) + 2, y: Math.ceil(stage.box.y) + 2 };
    for (const layer of ["Before", "After"]) {
      await page.getByLabel("Comparison mode").getByText(layer).click();
      const { box, color } = await painted(besidePicture);
      expectBox(box, fitted(recording, stage.box));
      expect(color, layer).toEqual(BLACK);
    }
    await page.getByLabel("Exit fullscreen").click();
    await settled();
    expect(await chat()).toEqual(inline);
  }, 30_000);

for (const [how, before] of [
  ["the browser's", undefined],
  ["our own", refuseFullScreen],
] as const)
  it(`a review keeps its controls clear of a sideways phone's cutout in ${how} full screen`, async () => {
    await review("wide", { screen: "sideways", before, fresh: true });
    await sidewaysInsets();
    await page.getByLabel("Enter fullscreen").click();
    await settled();
    const [width, height] = SCREENS.sideways;
    for (const name of ["Play", "Exit fullscreen"]) {
      const box = (await page.getByLabel(name, { exact: true }).boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(59);
      expect(box.x + box.width).toBeLessThanOrEqual(width - 59);
      expect(box.y + box.height).toBeLessThanOrEqual(height - 21);
    }
  }, 30_000);

it("an app fills the screen, and the chat is as it was after", async () => {
  await open(
    "App",
    {},
    {
      before: () => {
        const posted: number[] = [];
        Object.assign(window, { posted });
        window.addEventListener("message", ({ data }) => {
          if (data?.type === "height") posted.push(data.height);
        });
      },
    },
  );
  await page.waitForFunction(() => document.querySelector("iframe")!.clientHeight === 300);
  // It posts a height once, not again as its width changes.
  for (const width of [700, 600, 1727]) {
    await page.setViewportSize({ width, height: 1117 });
    await settled();
  }
  expect(await page.evaluate(() => (window as unknown as { posted: number[] }).posted)).toEqual([
    300,
  ]);
  await page.evaluate(() => document.querySelector("#chat")!.scrollTo(0, 1e6));
  const before = await chat();
  const press = async (name: string) => {
    await page.hover("dialog");
    await page.getByLabel(name).click();
    await settled();
  };
  await press("Full screen");
  const box = await page.evaluate(() =>
    document.querySelector("dialog")!.getBoundingClientRect().toJSON(),
  );
  expectBox(box, screenBox("wide"));
  await press("Close full screen");
  expect(await chat()).toEqual(before);

  // What it grows to in full screen, it also has after, though its height is then the same.
  await press("Full screen");
  await page.frameLocator("iframe").locator("div").click();
  await press("Close full screen");
  await page.waitForFunction(() => document.querySelector("iframe")!.clientHeight === 500);
}, 30_000);

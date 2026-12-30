/** The real banner in Chromium, for tests of what only a page with layout can show. */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "bun";
import { chromium, type Browser, type Page } from "playwright-core";
import { CAPTAIN_EMPTY_HIDE_CSS } from "../src/app/overview-default.ts";
import { compileClasses, CONTROLS_CSS, ROOT, TOUCH_TYPE } from "./browser-css.ts";

const CAPTAIN = resolve(ROOT, "plugins/captain");

/** The page's script: the banner and its fixtures, which only name `vitest` for their checks. */
async function bundle(): Promise<string> {
  const built = await build({
    entrypoints: [resolve(CAPTAIN, "test/browser-banner.ts")],
    target: "browser",
    format: "iife",
    define: { __BB_PLUGIN_ID__: '"captain"', "process.env.NODE_ENV": '"test"' },
    plugins: [
      {
        name: "browser-fixture",
        setup(builder) {
          builder.onResolve({ filter: /^vitest$/ }, () => ({
            path: "vitest",
            namespace: "fixture",
          }));
          builder.onLoad({ filter: /^vitest$/, namespace: "fixture" }, () => ({
            contents: "export const expect = null, vi = null;",
            loader: "js",
          }));
        },
      },
    ],
  });
  const script = built.outputs.find((output) => output.kind === "entry-point");
  if (!script) throw new Error("Missing browser banner bundle");
  return script.text();
}

/** Every word of the sources that draw the banner: its classes are among them. */
const words = ["plugins/captain/src/app", "packages/ui/src"].flatMap((dir) =>
  readdirSync(resolve(ROOT, dir))
    .filter((name) => /(?<!\.test)\.tsx?$/u.test(name))
    // Not at a single quote, which a class can hold.
    .flatMap((name) => readFileSync(resolve(ROOT, dir, name), "utf8").split(/[\s"`]+/u)),
);

/**
 * Waits for the page's next frame, which the browser draws by its own clock: an observer hears of
 * a change only then, a `ResizeObserver` before an `IntersectionObserver` such as this one.
 */
export const nextFrame = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const frame = new IntersectionObserver(() => {
          frame.disconnect();
          resolve();
        });
        frame.observe(document.documentElement);
      }),
  );
/** How long a page may go without drawing. */
const FRAME_MS = 17;

/** Lets the page's clock go on for `ms`, and what slides arrive. */
export async function pass(page: Page, ms: number) {
  if (ms >= FRAME_MS) await nextFrame(page);
  await page.clock.runFor(ms);
  await page.evaluate(() => {
    for (const each of document.getAnimations())
      if (each.effect?.getComputedTiming().endTime !== Infinity) each.finish();
  });
}
/** Lets it go on in short steps until the page is as `done` says: well within half a second. */
export async function until<T>(page: Page, done: (arg: T) => boolean, arg: T, what: string) {
  for (let step = 0; step < 20; step++) {
    if (await page.evaluate(done as (arg: unknown) => boolean, arg)) return pass(page, 0);
    await pass(page, 10);
  }
  throw new Error(`Never came: ${what}`);
}

export type Scene = NonNullable<Parameters<typeof window.captain.mount>[0]>;
/** Draws the banner afresh with a scene of `browser-banner.ts`. */
export async function drawBanner(page: Page, scene?: Scene) {
  let drawn = false;
  const drawing = page
    .evaluate((o) => window.captain.mount(o), scene)
    .finally(() => void (drawn = true));
  while (!drawn) await pass(page, 10);
  await drawing;
}

export type BannerPages = Awaited<ReturnType<typeof bannerPages>>;
/** Starts a browser whose pages draw the banner over a composer, as bb places it. */
export async function bannerPages() {
  const [browser, script, css] = await Promise.all([
    chromium.launch(),
    bundle(),
    compileClasses(words).then(
      (classes) => classes + CONTROLS_CSS + TOUCH_TYPE + CAPTAIN_EMPTY_HIDE_CSS,
    ),
  ]);
  /** A taller banner grows upward until it has to scroll. */
  async function open(
    width: number,
    context: NonNullable<Parameters<Browser["newContext"]>[0]>,
  ): Promise<Page> {
    const page = await (await browser.newContext(context)).newPage();
    page.setDefaultTimeout(20_000);
    const body = `<!doctype html><meta name="viewport" content="width=device-width"><style>${css}
      body { margin: 0; height: 100vh; display: flex; flex-direction: column; justify-content: end;
        align-items: center; padding-bottom: 150px; box-sizing: border-box }
      body > div { width: ${width}px }</style><body>`;
    // A page of some site, so the banner has storage.
    await page.route("**/*", (route) =>
      route.fulfill({ contentType: "text/html; charset=utf-8", body }),
    );
    // It stands still but for `pass`, so nothing depends on how fast a test talks to the browser.
    await page.clock.install({ time: 0 });
    await page.clock.pauseAt(1000);
    await page.goto("http://captain.test/");
    await page.addScriptTag({ content: script });
    return page;
  }
  return { open, close: () => browser.close() };
}

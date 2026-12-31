// Photographs a prepared block in the server's own sandboxed Chromium: no
// network, no user profile, no BB page. The browser lives for one preview.
import { createRequire } from "node:module";
import { Effect } from "effect";
import type { Browser, Page } from "playwright-core";
import type { PreviewPage } from "../../contract/preview";
import { APP_SANDBOX, buildSrcdoc, resolveTheme } from "../../core/app-block/appDocument";
import { attempt, CallFailed } from "../bb";
import { inspectLayout } from "./layout";
import type { PreparedBlock } from "./prepare";

declare const genuiPreview: PreviewPage;

export interface PreviewOptions {
  /** One viewport width; a tablet's and a phone's when absent. */
  readonly width?: number;
  readonly appearance?: "light" | "dark";
}

export type PreviewPart =
  | { type: "image"; mimeType: "image/png"; data: string }
  | { type: "text"; text: string };

type Theme = NonNullable<PreviewOptions["appearance"]>;

const MAX_HEIGHT = 1600;
const MAX_PNG_BYTES = 1_500_000;
const requireModule = createRequire(import.meta.url);

// A small host surface for the plugin's scoped utilities. The selected BB
// theme supplies the real palette when available. No page or session is opened.
const BASE = `
@layer theme, base, components, utilities;
@layer base {
:root {
 --background: Canvas; --foreground: CanvasText; --card: Canvas;
 --muted: color-mix(in srgb,CanvasText 8%,Canvas); --muted-foreground: GrayText;
 --surface-recessed: var(--muted); --border: color-mix(in srgb,CanvasText 18%,Canvas);
 --primary: Highlight; --primary-foreground: HighlightText; --timeline-accent: var(--primary); --radius: .5rem;
 --font-sans: var(--preview-font);
 --bb-monokai-ui-font: var(--preview-font); --preview-font: -apple-system,BlinkMacSystemFont,"SF Pro Text","SF Pro Display",system-ui,sans-serif;
 --font-mono: ui-monospace,monospace;
}
*, *::before, *::after { box-sizing: border-box; border: 0 solid var(--border); }
body, p, h1, h2, h3, ol, ul, button, input, select { margin: 0; padding: 0; }
ol, ul { list-style: none; }
body { font: 14px/1.5 var(--font-sans); color: var(--foreground); background: var(--background); display: flow-root; }
button, input, select { font: inherit; color: inherit; background: transparent; }
svg, img, iframe { display: block; }
}
`;

async function mountApp(page: Page, content: Extract<PreparedBlock, { kind: "app" }>) {
  const style = await page.evaluate(() => {
    const computed = getComputedStyle(document.documentElement);
    return Object.fromEntries(
      [...computed]
        .filter((key) => key.startsWith("--") || key === "color-scheme" || key === "font-family")
        .map((key) => [key, computed.getPropertyValue(key)]),
    );
  });
  const srcdoc = buildSrcdoc(content.html, {
    scripts: content.scripts,
    theme: resolveTheme((key) => style[key] ?? ""),
    motionOff: true,
    storage: {},
  });
  await page.evaluate(
    ({ srcdoc, sandbox }) =>
      new Promise<void>((resolve) => {
        const frame = document.createElement("iframe");
        frame.style.cssText = "width:100%;height:800px;border:0";
        frame.setAttribute("sandbox", sandbox);
        frame.referrerPolicy = "no-referrer";
        frame.addEventListener("load", () => resolve(), { once: true });
        frame.srcdoc = srcdoc;
        document.body.append(frame);
      }),
    { srcdoc, sandbox: APP_SANDBOX },
  );
  const frame = page.mainFrame().childFrames()[0];
  if (!frame || frame.url() !== "about:srcdoc") throw new Error("The app frame did not load.");
  return frame;
}

/** Runs `block` in an empty page and photographs it, with what looked wrong on the way. */
const capture = Effect.fnUntraced(function* (
  page: Page,
  block: PreparedBlock,
  css: string,
  appearance: string,
  width: number,
) {
  const messages: string[] = [];
  const note = (text: string) => {
    if (messages.length < 12) messages.push(text.slice(0, 300));
  };
  page.on("pageerror", (error) => note(`exception: ${error.message}`));
  page.on("console", (message) => note(`${message.type()}: ${message.text()}`));
  yield* attempt(() =>
    page.setContent(
      `<!doctype html><html class="${appearance}" style="color-scheme:${appearance}"><body></body></html>`,
    ),
  );
  yield* attempt(() => page.addStyleTag({ content: BASE }));
  if (css !== "") yield* attempt(() => page.addStyleTag({ content: css }));
  let frame = page.mainFrame();
  if (block.kind === "app") {
    frame = yield* attempt(() => mountApp(page, block));
  } else {
    if (block.project) note("Live project data is unavailable in the offline preview.");
    yield* attempt(() => page.addStyleTag({ content: block.css }));
    yield* attempt(() => page.addScriptTag({ content: block.script }));
    yield* attempt(() =>
      page.evaluate((json) => genuiPreview.mount(JSON.parse(json)), JSON.stringify(block.data)),
    );
  }

  const measured = yield* attempt(() => frame.evaluate(inspectLayout));
  const height = Math.min(MAX_HEIGHT, Math.max(80, measured.height));
  if (block.kind === "app") {
    yield* attempt(() =>
      page.locator("iframe").evaluate((node, px) => {
        node.style.height = px + "px";
      }, height),
    );
  }
  const png = yield* attempt(() =>
    page.screenshot({ type: "png", clip: { x: 0, y: 0, width, height }, timeout: 5000 }),
  );
  const report = { ...measured, capturedHeight: height, console: messages };
  const picture: PreviewPart =
    png.length <= MAX_PNG_BYTES
      ? { type: "image", mimeType: "image/png", data: png.toString("base64") }
      : { type: "text", text: "PNG too large. Preview a smaller section." };
  return [{ type: "text", text: JSON.stringify(report) } satisfies PreviewPart, picture];
});

/**
 * Chromium for as long as the scope is open. Launching can't be interrupted, so
 * a browser that comes up after the preview was cancelled is still closed;
 * Playwright's own timeout bounds that wait.
 */
const openBrowser = Effect.acquireRelease(
  attempt(() => {
    const { chromium }: typeof import("playwright-core") = requireModule("playwright-core");
    return chromium.launch({ headless: true, chromiumSandbox: true, timeout: 8000 });
  }).pipe(
    Effect.mapError(({ message, code, cause }) => {
      const missing = message.includes("Executable doesn't exist");
      return new CallFailed({
        message: missing
          ? "Preview needs Chromium. Run playwright-core install --only-shell chromium in the plugin checkout on the BB server."
          : "Could not launch sandboxed Chromium on the BB server. Check browser installation and OS support.",
        code,
        cause,
      });
    }),
  ),
  (browser) => Effect.ignore(attempt(() => browser.close())),
);

const openPage = Effect.fnUntraced(function* (browser: Browser, width: number, appearance: Theme) {
  const context = yield* Effect.acquireRelease(
    attempt(() =>
      browser.newContext({
        viewport: { width, height: MAX_HEIGHT },
        colorScheme: appearance,
        reducedMotion: "reduce",
        offline: true,
        serviceWorkers: "block",
        acceptDownloads: false,
        hasTouch: width <= 480,
      }),
    ),
    (opened) => Effect.ignore(attempt(() => opened.close())),
  );
  yield* attempt(() => context.route("**/*", (route) => route.abort()));
  return yield* attempt(() => context.newPage());
});

/** The block at each width: a report of its layout and console, then its picture. */
export const photograph = Effect.fnUntraced(function* (
  block: PreparedBlock,
  css: string,
  { width, appearance = "dark" }: PreviewOptions,
) {
  const browser = yield* openBrowser;
  const shots = yield* Effect.forEach(width === undefined ? [768, 390] : [width], (each) =>
    Effect.scoped(
      Effect.flatMap(openPage(browser, each, appearance), (page) =>
        capture(page, block, css, appearance, each),
      ),
    ),
  );
  return shots.flat();
}, Effect.scoped);

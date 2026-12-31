import { createRequire } from "node:module";
import type { Browser, Page } from "playwright-core";
import { APP_SANDBOX, buildSrcdoc, resolveTheme } from "../../core/app-block/appDocument";
import type { PreviewPage } from "../../contract/preview";
import { inspectLayout } from "./layout";
import type { prepareUi } from "./ui";

declare const genuiPreview: PreviewPage;

type Content =
  | Awaited<ReturnType<typeof prepareUi>>
  | { kind: "app"; html: string; scripts: string[] };

export interface PreviewOptions {
  width?: number;
  appearance?: "light" | "dark";
}

export type PreviewPart =
  | { type: "image"; mimeType: "image/png"; data: string }
  | { type: "text"; text: string };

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
 --primary: Highlight; --primary-foreground: HighlightText; --radius: .5rem;
 --font-sans: var(--preview-font);
 --bb-monokai-ui-font: var(--preview-font); --preview-font: -apple-system,BlinkMacSystemFont,"SF Pro Text","SF Pro Display",system-ui,sans-serif;
 --font-mono: ui-monospace,monospace;
}
*, *::before, *::after { box-sizing: border-box; border: 0 solid var(--border); }
body, p, h1, h2, h3, button, input, select { margin: 0; padding: 0; }
body { font: 14px/1.5 var(--font-sans); color: var(--foreground); background: var(--background); display: flow-root; }
button, input, select { font: inherit; color: inherit; background: transparent; }
svg, img, iframe { display: block; }
}
`;

async function mountApp(page: Page, content: Extract<Content, { kind: "app" }>) {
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

async function capture(
  page: Page,
  content: Content,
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
  await page.setContent(
    `<!doctype html><html class="${appearance}" style="color-scheme:${appearance}"><body></body></html>`,
  );
  await page.addStyleTag({ content: BASE });
  if (css) await page.addStyleTag({ content: css });
  let frame = page.mainFrame();
  if (content.kind === "app") {
    frame = await mountApp(page, content);
  } else {
    if (content.project) note("Live project data is unavailable in the offline preview.");
    await page.addStyleTag({ content: content.css });
    await page.addScriptTag({ content: content.script });
    await page.evaluate(
      (json) => genuiPreview.mount(JSON.parse(json)),
      JSON.stringify(content.data),
    );
  }
  const measured = await frame.evaluate(inspectLayout);
  const height = Math.min(MAX_HEIGHT, Math.max(80, measured.height));
  if (content.kind === "app") {
    await page.locator("iframe").evaluate((node, px) => {
      node.style.height = px + "px";
    }, height);
  }
  const png = await page.screenshot({
    type: "png",
    clip: { x: 0, y: 0, width, height },
    timeout: 5000,
  });
  const report = { ...measured, capturedHeight: height, console: messages };
  const parts: PreviewPart[] = [{ type: "text", text: JSON.stringify(report) }];
  if (png.length <= MAX_PNG_BYTES) {
    parts.push({ type: "image", mimeType: "image/png", data: png.toString("base64") });
  } else {
    parts.push({ type: "text", text: "PNG too large. Preview a smaller section." });
  }
  return parts;
}

export async function previewInBrowser(
  content: Content,
  css: string,
  options: PreviewOptions,
  signal: AbortSignal,
) {
  const { chromium }: typeof import("playwright-core") = requireModule("playwright-core");
  const appearance = options.appearance ?? "dark";
  const widths = options.width ? [options.width] : [768, 390];
  signal.throwIfAborted();
  let browser: Browser;
  try {
    browser = await chromium.launch({ headless: true, chromiumSandbox: true, timeout: 8000 });
  } catch (cause) {
    const missing = cause instanceof Error && cause.message.includes("Executable doesn't exist");
    throw new Error(
      missing
        ? "Preview needs Chromium. Run playwright-core install --only-shell chromium in the plugin checkout on the BB server."
        : "Could not launch sandboxed Chromium on the BB server. Check browser installation and OS support.",
      { cause },
    );
  }
  const stop = () => {
    void browser.close().catch(() => {});
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const parts: PreviewPart[] = [];
    for (const width of widths) {
      signal.throwIfAborted();
      const context = await browser.newContext({
        viewport: { width, height: MAX_HEIGHT },
        colorScheme: appearance,
        reducedMotion: "reduce",
        offline: true,
        serviceWorkers: "block",
        acceptDownloads: false,
        hasTouch: width <= 480,
      });
      await context.route("**/*", (route) => route.abort());
      const page = await context.newPage();
      parts.push(...(await capture(page, content, css, appearance, width)));
      await context.close();
    }
    return parts;
  } finally {
    signal.removeEventListener("abort", stop);
    await browser.close();
  }
}

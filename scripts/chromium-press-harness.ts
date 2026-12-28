/**
 * Shared headless-Chromium harness for UI press and theme-token contract tests
 * (`scripts/kit-press.test.ts` and `scripts/prompt-banner-contract.test.ts`).
 */
import { readFileSync } from "node:fs";
import {
  chromium,
  type Browser,
  type BrowserContextOptions,
  type CDPSession,
  type Page,
} from "playwright-core";

export const CONTROLS_CSS = readFileSync("packages/ui/src/controls.css", "utf8");
export const MONOKAI_CSS = readFileSync("plugins/monokai/themes/bb-monokai.css", "utf8");

/** Tokens whose declarations are identical between bb's light and dark themes. */
const BB_CORE_SHARED_VARS = `  --background: var(--canvas);
  --foreground: var(--ink);
  --popover: var(--canvas);
  --ring: var(--primary);`;

/** Core bb light tokens shared by both suites (apps/app/src/components/ui/theme.css). */
const BB_CORE_LIGHT_VARS = `  --canvas: oklch(1 0 0);
  --ink: oklch(0.3211 0 0);
${BB_CORE_SHARED_VARS}
  --primary: oklch(0.27 0 0);
  --muted-foreground: oklch(0.44 0 0);
  --state-hover: color-mix(in oklab, var(--ink) 5.9%, transparent);
  --state-active: color-mix(in oklab, var(--ink) 11.8%, transparent);
  --input: color-mix(in oklch, var(--ink) 29.5%, var(--canvas));`;

/** Core bb dark token overrides shared by both suites. */
const BB_CORE_DARK_VARS = `  --canvas: oklch(0.195 0 0);
  --ink: oklch(0.81 0 0);
  --primary: oklch(0.82 0 0);
  --muted-foreground: oklch(0.78 0 0);
  --state-hover: color-mix(in oklab, var(--ink) 13.8%, transparent);
  --state-active: color-mix(in oklab, var(--ink) 22.5%, transparent);
  --input: color-mix(in oklch, var(--ink) 32.6%, var(--canvas));`;

export function buildBbLightTokenCss(extraVars: string): string {
  return `:root {\n${BB_CORE_LIGHT_VARS}\n${extraVars}\n}`;
}

export function buildBbDarkTokenCss(
  extraVars: string,
  options: { includeLightRoot?: string } = {},
): string {
  const darkBlock = options.includeLightRoot
    ? `.dark {\n${BB_CORE_DARK_VARS}\n${extraVars}\n}`
    : `.dark {\n${BB_CORE_DARK_VARS}\n${BB_CORE_SHARED_VARS}\n${extraVars}\n}`;
  return options.includeLightRoot ? `${options.includeLightRoot}\n${darkBlock}` : darkBlock;
}

export type TouchMouseEventType = "mousePressed" | "mouseMoved" | "mouseReleased";

/** Sends a single touch event through Chromium's gesture recognizer via CDP. */
export async function sendTouchEvent(
  cdp: CDPSession,
  type: TouchMouseEventType,
  x: number,
  y: number,
): Promise<void> {
  await cdp.send("Input.emulateTouchFromMouseEvent", {
    type,
    x,
    y,
    button: "left",
    clickCount: 1,
  });
}

export function launchChromium(): Promise<Browser> {
  return chromium.launch();
}

export async function withChromiumBrowser<T>(run: (browser: Browser) => Promise<T>): Promise<T> {
  const browser = await launchChromium();
  try {
    return await run(browser);
  } finally {
    await browser.close();
  }
}

export async function withBrowserPage<T>(
  browser: Browser,
  options: BrowserContextOptions,
  run: (page: Page) => Promise<T>,
): Promise<T> {
  const context = await browser.newContext(options);
  try {
    const page = await context.newPage();
    return await run(page);
  } finally {
    await context.close();
  }
}

export async function withTouchPage<T>(
  browser: Browser,
  options: Omit<BrowserContextOptions, "hasTouch" | "isMobile">,
  run: (page: Page, cdp: CDPSession) => Promise<T>,
): Promise<T> {
  const context = await browser.newContext({ ...options, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  try {
    return await run(page, cdp);
  } finally {
    await cdp.detach().catch(() => {});
    await context.close();
  }
}

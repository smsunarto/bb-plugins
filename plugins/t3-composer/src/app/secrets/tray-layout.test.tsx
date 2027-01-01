// @vitest-environment jsdom
/**
 * Lays the tray of intercepted secrets out in Chromium: on a phone the names stay readable, the
 * masked values can be told apart, and no control leaves the tray. The secrets are made up.
 */
import { pageCss } from "@bb-plugins/testing/page-css";
import { cleanup, render } from "@testing-library/react";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import { maskSecretValue } from "../../core/secret-detect";
import { SecretPasteTray } from "./SecretPasteTray";
import { SecretPasteTraySlot } from "./SecretPasteTraySlot";
import type { StagedSecret } from "./state";
import type { SecretPasteController } from "./useSecretPaste";

let browser: Browser;
let phonePage: Page;
let desktopPage: Page;
const cssCache = new Map<string, Promise<string>>();
const cachedCss = (html: string) => {
  let pending = cssCache.get(html);
  if (!pending) {
    pending = pageCss(html);
    cssCache.set(html, pending);
  }
  return pending;
};
beforeAll(async () => {
  browser = await chromium.launch();
  const phoneCtx = await browser.newContext({
    viewport: { width: 390, height: 700 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 3,
  });
  phonePage = await phoneCtx.newPage();
  const desktopCtx = await browser.newContext({ viewport: { width: 800, height: 700 } });
  desktopPage = await desktopCtx.newPage();
});
afterAll(() => browser.close());
afterEach(cleanup);

function staged(name: string, value: string, provider: string | null): StagedSecret {
  return {
    id: name,
    name,
    value,
    masked: maskSecretValue(value),
    provider,
    source: "assignment",
    rawLine: `${name}=${value}`,
  };
}

const LONG_A = "STOREFRONT_CHECKOUT_PAYMENTS_LIVE_API_KEY";
const LONG_B = "STOREFRONT_CHECKOUT_PAYMENTS_TEST_API_KEY";
const madeUp = (tail: string) => ["github", "pat", `${"madeup".repeat(5)}${tail}`].join("_");
const SECRETS = [
  staged(LONG_A, madeUp("AAAA"), "GitHub"),
  staged(LONG_B, madeUp("BBBB"), "GitHub"),
];

function controller(overrides: Partial<SecretPasteController> = {}): SecretPasteController {
  return {
    stagedSecrets: SECRETS,
    revealedIds: new Set(),
    duplicateNames: new Set(),
    hasPendingSecrets: true,
    canSecure: true,
    isSecuring: false,
    confirmPasteRaw: false,
    submitBlockedNotice: false,
    secureError: null,
    ...overrides,
  } as SecretPasteController;
}

/** The composer's inner width is the phone's less 48px (app.css). */
async function openPage(html: string, width: number, device: "phone" | "desktop" = "phone") {
  const page = device === "phone" ? phonePage : desktopPage;
  await page.setViewportSize({ width, height: 700 });
  await page.setContent(
    `<meta name="viewport" content="width=device-width, initial-scale=1"><style>${await cachedCss(html)}</style><body style="padding:24px">${html}</body>`,
  );
  return page;
}

/** The characters of an element's text that no box above it cuts off. */
const visibleText = (page: Page, selector: string) =>
  page.locator(selector).evaluateAll((elements) => {
    const cutBy = (box: Element) => {
      // An ellipsis takes the place of the last character that fits.
      const ellipsis = box.scrollWidth > box.clientWidth ? 12 : 0;
      const clips = getComputedStyle(box).overflowX !== "visible";
      return clips ? box.getBoundingClientRect().right - ellipsis + 0.5 : Infinity;
    };
    const textOf = (element: Element) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let seen = "";
      while (walker.nextNode()) {
        const node = walker.currentNode as Text;
        let edge = Infinity;
        for (let box = node.parentElement; box; box = box.parentElement)
          edge = Math.min(edge, cutBy(box));
        seen += [...node.data]
          .filter((_, index) => {
            const range = document.createRange();
            range.setStart(node, index);
            range.setEnd(node, index + 1);
            return range.getBoundingClientRect().right <= edge;
          })
          .join("");
      }
      return seen;
    };
    return elements.map(textOf);
  });

/** How far the furthest control or text reaches past the tray's inner edge. */
const overflow = (page: Page) =>
  page.locator("[data-t3-secret-tray]").evaluate((tray) => {
    const edge = tray.getBoundingClientRect().right - 10;
    return Math.max(
      ...[...tray.querySelectorAll("*")].map((child) =>
        Math.round(child.getBoundingClientRect().right - edge),
      ),
    );
  });

describe.each([360, 390])("the secret tray on a %ipx phone", (width) => {
  it("shows enough of two long names and of their masked values", async () => {
    const { container } = render(<SecretPasteTray state={controller()} />);
    const page = await openPage(container.innerHTML, width);

    for (const name of await visibleText(page, "[data-t3-secret-chip] button[title^=Rename]"))
      expect(name.length).toBeGreaterThanOrEqual(16);
    const masked = await visibleText(page, "[data-t3-secret-preview]");
    expect(masked.map((value) => value.slice(-4))).toEqual(["AAAA", "BBBB"]);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });

  it("keeps Cancel inside the tray while it asks about pasting as is", async () => {
    const { container } = render(<SecretPasteTray state={controller({ confirmPasteRaw: true })} />);
    const page = await openPage(container.innerHTML, width);

    expect(await overflow(page)).toBeLessThanOrEqual(0);
    for (const name of ["Confirm paste", "Cancel"]) {
      const box = await page.getByRole("button", { name }).boundingBox();
      expect(box!.height).toBeGreaterThanOrEqual(44);
    }
  });

  it("holds the tray's height while its chunk loads", async () => {
    const loading = render(<SecretPasteTraySlot state={controller()} />).container.innerHTML;
    cleanup();
    const loaded = render(<SecretPasteTray state={controller()} />).container.innerHTML;
    const heights: number[] = [];
    for (const html of [loading, loaded]) {
      const page = await openPage(html, width);
      heights.push(
        await page.locator("section").evaluate((tray) => tray.getBoundingClientRect().height),
      );
    }
    expect(Math.abs(heights[0]! - heights[1]!)).toBeLessThanOrEqual(2);
  });
});

it("keeps a short secret on one line in a wide composer", async () => {
  const { container } = render(
    <SecretPasteTray
      state={controller({ stagedSecrets: [staged("MAIL_TOKEN", "madeup-value-1234", null)] })}
    />,
  );
  const page = await openPage(container.innerHTML, 800, "desktop");
  expect(
    await page
      .locator("[data-t3-secret-chip]")
      .evaluate((chip) => chip.getBoundingClientRect().height),
  ).toBe(38);
});

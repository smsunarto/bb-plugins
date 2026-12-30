// The phone drawer's top row beside the rail, in Chromium: every plugin's list starts at one height.
import assert from "node:assert/strict";
import { afterAll, beforeAll, it } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import { chromium, type Browser } from "playwright-core";

installDom();
const { mountPhoneDrawerStyle } = await import("../lib/phone-drawer-style.ts");
const controller = new AbortController();
mountPhoneDrawerStyle(document, controller.signal);
const css = document.querySelector("[data-gtd-phone-drawer-style]")!.textContent!;
controller.abort();

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(() => browser?.close());

/** bb's drawer as it draws it: a 48px row with Back and Forward, then the rail beside the list. */
const drawer = ({ rail, own }: { rail: boolean; own: boolean }) => `
  <style>${css}
    [data-testid$="sidebar-top-reserve-row"] { display: flex; height: 48px; }
    button { height: 32px; }
  </style>
  <div data-sidebar="panel" data-vaul-drawer-direction="left">
    <div data-testid="${own ? "app" : "plugin"}-sidebar-top-reserve-row">${own ? OWN : ""}
      <div><button aria-label="Go back"></button><button aria-label="Go forward"></button></div>
    </div>
    <div data-sidebar-navigation-placement="rail">
      ${rail ? '<div><div data-bb-plugin="gtd-sidebar"><nav data-testid="app-nav-rail"></nav></div></div>' : ""}
    </div>
    <div data-testid="nav-rail-sidebar-body">List</div>
  </div>`;
const OWN = '<div data-sidebar-header-slot><div data-bb-plugin="gtd-sidebar"></div></div>';

async function listTop(html: string, touch: boolean): Promise<number> {
  const context = await browser.newContext({
    viewport: { width: 390, height: 800 },
    hasTouch: touch,
    isMobile: touch,
  });
  try {
    const page = await context.newPage();
    await page.setContent(
      `<!doctype html><meta name="viewport" content="width=device-width"><style>body { margin: 0; }</style>${html}`,
    );
    return (await page.getByTestId("nav-rail-sidebar-body").boundingBox())!.y;
  } finally {
    await context.close();
  }
}

it("starts another plugin's list where the thread list starts, in any theme", async () => {
  const own = await listTop(drawer({ rail: true, own: true }), true);
  assert.equal(own, 0);
  assert.equal(await listTop(drawer({ rail: true, own: false }), true), own);
});

it("keeps bb's top row without the rail, and in a narrow window with a mouse", async () => {
  assert.equal(await listTop(drawer({ rail: false, own: false }), true), 48);
  assert.equal(await listTop(drawer({ rail: true, own: false }), false), 48);
});

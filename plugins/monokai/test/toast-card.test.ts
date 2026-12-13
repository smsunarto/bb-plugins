import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

test("Sonner wrappers stay bare around bb’s toast card", async () => {
  const css = await readFile(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.setContent(`<html class="dark"><style>${css}</style>
      <ol data-sonner-toaster><li class="bb-app-toast" data-sonner-toast>
        <div data-content><div data-title>
          <div id="card" style="background:var(--popover);border:1px solid var(--border)">
            <div><div>✓</div><div><div><div data-testid="app-toast-title">${"Merged ".repeat(30)}</div></div></div></div>
          </div>
        </div></div>
      </li></ol></html>`);
    for (const selector of ["[data-content]", "[data-title]"]) {
      const surface = await page.locator(selector).evaluate((el) => {
        const s = getComputedStyle(el);
        return [s.backgroundColor, s.padding, s.borderWidth, s.boxShadow];
      });
      expect(surface).toEqual(["rgba(0, 0, 0, 0)", "0px", "0px", "none"]);
    }
    const card = page.locator("#card");
    expect(await card.evaluate((el) => getComputedStyle(el).boxShadow)).not.toBe("none");
    const title = page.getByTestId("app-toast-title");
    expect(
      await title.evaluate(
        (el) => el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === "ellipsis",
      ),
    ).toBe(true);
    await page.locator("li").evaluate((el) => el.setAttribute("data-monokai-archive-toast", ""));
    expect(await title.isVisible()).toBe(true);
  } finally {
    await browser.close();
  }
});

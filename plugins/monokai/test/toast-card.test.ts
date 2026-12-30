import { expect, test } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";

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

test("single-row toast centers its icon and title beside the dismiss control", async () => {
  const css = await readFile(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(`<html class="dark"><style>:root { --spacing: .25rem } button {box-sizing:border-box} ${css}</style>
      <ol data-sonner-toaster><li class="bb-app-toast" data-sonner-toast>
        <div data-content><div data-title><div id="card">
          <div style="display:flex">
            <div id="icon" style="height:16px;width:16px"></div>
            <div><div><div><div data-testid="app-toast-title">Sent 1 annotation to this thread.</div></div></div></div>
            <button aria-label="Dismiss notification">×</button>
          </div>
        </div></div></div>
      </li></ol></html>`);
    const gaps = await page.locator("#card").evaluate((card) => {
      const bounds = card.getBoundingClientRect();
      return Array.from(
        card.querySelectorAll("#icon, [data-testid=app-toast-title], button"),
        (el) => {
          const rect = el.getBoundingClientRect();
          return rect.top - bounds.top - (bounds.bottom - rect.bottom);
        },
      );
    });
    expect(gaps).toEqual([0, 0, 0]);

    // A narrow desktop window still needs the compact hit area.
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => matchMedia("(pointer: fine)").matches)).toBe(true);
    const dismiss = page.getByRole("button", { name: "Dismiss notification" });
    expect(await dismiss.boundingBox()).toMatchObject({ width: 20, height: 20 });
    const misses = await dismiss.evaluate((button) => {
      const rect = button.getBoundingClientRect();
      const left = rect.x + rect.width / 2 - 22;
      const top = rect.y + rect.height / 2 - 22;
      let count = 0;
      for (let y = 0.5; y < 44; y++) {
        for (let x = 0.5; x < 44; x++) {
          if (!button.contains(document.elementFromPoint(left + x, top + y))) count++;
        }
      }
      return count;
    });
    expect(misses).toBe(0);
  } finally {
    await browser.close();
  }
});

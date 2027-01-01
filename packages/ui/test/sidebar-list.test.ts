import { browserScript } from "@bb-plugins/testing/browser";
/**
 * The sidebar list in Chromium, under the real Tailwind and its own stylesheet:
 * the columns, heights, keys, focus, folds and touch targets every sidebar
 * built from it shares. The numbers are the main sidebar's.
 */
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { readFileSync } from "node:fs";
import { compile } from "tailwindcss";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright-core";

const COLORS = {
  sidebar: "rgb(10, 10, 10)",
  "sidebar-foreground": "rgb(150, 150, 150)",
  "sidebar-accent": "rgb(30, 30, 30)",
  "sidebar-accent-foreground": "rgb(240, 240, 240)",
  "muted-foreground": "rgb(140, 140, 140)",
  "surface-selected": "rgb(50, 50, 50)",
  "state-active": "rgb(60, 60, 60)",
  ring: "rgb(0, 0, 200)",
};
const { resolve } = createRequire(import.meta.url);
let browser: Browser;
let script: string;
let css: string;

beforeAll(async () => {
  script = await browserScript(new URL("./fixtures/sidebar-entry.tsx", import.meta.url).pathname, {
    minify: true,
    stub: {
      specifier: "@get-bb/plugin-sdk/app",
      source: `import { createElement } from "react";
              export const experimental_Icon = ({ name }) => createElement("svg", { "data-icon": name });`,
    },
  });
  const tailwind = await compile('@import "tailwindcss";', {
    loadStylesheet: async (id, base) => {
      const path = resolve(id === "tailwindcss" ? "tailwindcss/index.css" : id);
      return { path, base, content: readFileSync(path, "utf8") };
    },
  });
  const source = ["../src/sidebar-list.tsx", "./fixtures/sidebar-entry.tsx"]
    .map((file) => readFileSync(new URL(file, import.meta.url), "utf8"))
    .join("\n");
  css = [
    tailwind.build(source.match(/[\w:[\]./-]+/g) ?? []),
    ...["controls.css", "sidebar-list.css"].map((file) =>
      readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"),
    ),
    `:root { --radius: 8px; --radius-lg: 8px; --text-sm: 13px; --text-xs: 12px;
      ${Object.entries(COLORS)
        .map(([name, color]) => `--${name}: ${color};`)
        .join("")} }
     #root { display: flex; width: 320px; height: 600px; }`,
  ].join("\n");
  browser = await chromium.launch();
}, 120_000);
afterAll(() => browser?.close());

const DESKTOP: BrowserContextOptions = { viewport: { width: 1440, height: 700 } };
const PHONE: BrowserContextOptions = {
  viewport: { width: 390, height: 700 },
  hasTouch: true,
  isMobile: true,
};

async function open(
  options: BrowserContextOptions,
  run: (page: Page) => Promise<void>,
  alone = false,
) {
  const context = await browser.newContext({ reducedMotion: "reduce", ...options });
  try {
    const page = await context.newPage();
    await page.setContent(
      `<!doctype html><meta name="viewport" content="width=device-width"><style>${css}</style><div id="root"${alone ? " data-alone" : ""}></div>`,
    );
    await page.addScriptTag({ content: script });
    await page.getByRole("link", { name: alone ? "Icon 0" : "Top" }).waitFor();
    await run(page);
  } finally {
    await context.close();
  }
}

/** A row's parts, in px from the row's left edge. */
const measure = (page: Page, label: string) =>
  page.evaluate((name) => {
    const stop = document.querySelector(`[data-sidebar-row] > [aria-label="${name}"]`)!;
    const row = stop.closest("[data-sidebar-row]")!;
    const box = row.getBoundingClientRect();
    const left = (selector: string) => {
      const found = row.querySelector(selector);
      return found ? found.getBoundingClientRect().left - box.left : null;
    };
    const text = document.createRange();
    text.selectNodeContents(
      [...row.children].find((child) => child.textContent === name && child !== stop)!,
    );
    return {
      height: box.height,
      width: box.width,
      chevron: left('[data-icon="ChevronDown"]'),
      icon: left('[data-icon=""]'),
      iconSize: row.querySelector('[data-icon=""]')?.getBoundingClientRect().width ?? null,
      title: text.getBoundingClientRect().left - box.left,
      size: getComputedStyle(row).fontSize,
    };
  }, label);

const focused = (page: Page) =>
  page.evaluate(
    () => document.activeElement!.getAttribute("aria-label") ?? document.activeElement!.textContent,
  );
const press = async (page: Page, ...keys: string[]) => {
  for (const key of keys) await page.keyboard.press(key);
  return focused(page);
};
const link = (page: Page, name: string) => page.getByRole("link", { name, exact: true });

describe("columns", () => {
  for (const { name, options, height, size, iconSize, first, one, two, plain } of [
    {
      name: "desktop",
      options: DESKTOP,
      height: 32,
      size: "13px",
      iconSize: 12,
      first: { icon: 10, title: 32 },
      one: { chevron: 10, icon: 30, title: 48 },
      two: { chevron: 30, icon: 46, title: 64 },
      plain: { one: { chevron: 30, title: 48 }, two: { chevron: 46, title: 64 } },
    },
    {
      name: "phone",
      options: PHONE,
      height: 44,
      size: "12px",
      iconSize: 16,
      first: { icon: 12, title: 40 },
      one: { chevron: 12, icon: 32, title: 56 },
      two: { chevron: 32, icon: 48, title: 72 },
      plain: { one: { chevron: 32, title: 56 }, two: { chevron: 48, title: 72 } },
    },
  ]) {
    test(name, () =>
      open(options, async (page) => {
        await page.getByRole("button", { name: "Open Branch" }).click();
        expect(await measure(page, "Top")).toMatchObject({
          chevron: null,
          ...first,
          height,
          size,
          iconSize,
        });
        expect(await measure(page, "Branch")).toMatchObject({ ...one, height, size, iconSize });
        expect(await measure(page, "Child")).toMatchObject({ icon: null, title: two.title });
        expect(await measure(page, "Folder")).toMatchObject({ ...two, height });
        // Without an icon the chevron stands where the icon would.
        await page.getByRole("button", { name: "Plain" }).click();
        expect(await measure(page, "Plain")).toMatchObject({ icon: null, ...plain.one });
        expect(await measure(page, "Inner")).toMatchObject({ icon: null, ...plain.two });
      }),
    );
  }
});

test("arrows, Home and End go through headers and rows, and fold what they are on", () =>
  open(DESKTOP, async (page) => {
    await link(page, "Top").focus();
    expect(await press(page, "ArrowDown")).toBe("First");
    expect(await press(page, "ArrowDown")).toBe("Branch");
    // Right opens a row beside its page's link, then goes in; Left goes back out, then closes it.
    expect(await press(page, "ArrowRight")).toBe("Branch");
    expect(await press(page, "ArrowRight")).toBe("Child");
    expect(await press(page, "ArrowRight")).toBe("Child");
    expect(await press(page, "ArrowDown", "ArrowRight", "ArrowRight")).toBe("Deep");
    expect(await press(page, "ArrowLeft")).toBe("Folder");
    expect(await press(page, "ArrowLeft", "ArrowLeft")).toBe("Branch");
    expect(await press(page, "ArrowLeft")).toBe("Branch");
    await expectGone(page, "Child");
    expect(await press(page, "ArrowLeft")).toBe("First");
    expect(await press(page, "ArrowLeft", "ArrowDown")).toBe("Second");
    expect(await press(page, "End")).toBe("Row 29");
    expect(await press(page, "ArrowDown")).toBe("Row 29");
    expect(await press(page, "Home")).toBe("Top");
    expect(await press(page, "ArrowUp")).toBe("Top");
  }));

const expectGone = async (page: Page, name: string) =>
  expect(await link(page, name).count()).toBe(0);

test("a phone's targets are 44px: rows, chevrons, headers, actions and Retry", () =>
  open(PHONE, async (page) => {
    // The controls' own boxes, inside their row or header: what scripts/phone-layout.ts reads.
    const hit = (role: "link" | "button", name: string) =>
      page.getByRole(role, { name, exact: true }).evaluate((element) => {
        const box = element.getBoundingClientRect();
        const row = element.closest("[data-sidebar-row]")?.getBoundingClientRect() ?? box;
        return [box.width, box.height, box.left - row.left];
      });
    await page.getByRole("button", { name: "Open Branch" }).click();
    for (const [role, name] of [
      ["link", "Top"],
      ["button", "Close Branch"],
      ["button", "Folder"],
      ["button", "First"],
      ["button", "Add"],
      ["button", "4 more"],
      ["button", "Retry"],
    ] as const) {
      const [width, height, inside] = await hit(role, name);
      expect(width, `${name} width`).toBeGreaterThanOrEqual(44);
      expect(height, `${name} height`).toBeGreaterThanOrEqual(44);
      expect(inside, `${name} starts in its row`).toBeGreaterThanOrEqual(0);
    }
  }));

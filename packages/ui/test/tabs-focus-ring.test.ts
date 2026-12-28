/**
 * A kit tab rings only after keyboard input (tabs.tsx). Real browsers, real Tailwind CSS compiled
 * from the rendered classes: in Chromium and Firefox a click shows no ring, though Radix's own
 * trigger matches :focus-visible after one, and keyboard focus after any gesture renders the ring.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { build } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { compile } from "tailwindcss";
import {
  chromium,
  firefox,
  type Browser,
  type BrowserContext,
  type BrowserType,
  type CDPSession,
  type Page,
} from "playwright-core";

const RING = "rgb(0, 0, 200)";
const browsers: Record<string, Browser> = {};
let script: string;

beforeAll(async () => {
  const built = await build({
    entrypoints: [new URL("./fixtures/tabs-focus-entry.tsx", import.meta.url).pathname],
    target: "browser",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  if (!built.success) throw new AggregateError(built.logs, "tabs fixture build failed");
  script = await built.outputs.find((output) => output.path.endsWith(".js"))!.text();
  for (const [name, type] of [
    ["chromium", chromium],
    ["firefox", firefox],
  ] as [string, BrowserType][])
    browsers[name] = await type.launch();
}, 120_000);

afterAll(async () => {
  await Promise.all(Object.values(browsers).map((browser) => browser.close()));
});

/** Tailwind for the classes the fixture rendered, with the ring in a colour the test can find. */
async function css(page: Page): Promise<string> {
  const classes = await page.evaluate(() => {
    const names = new Set<string>();
    for (const el of document.querySelectorAll("[class]"))
      for (const name of el.classList) names.add(name);
    return [...names];
  });
  const path = createRequire(import.meta.url).resolve("tailwindcss/index.css");
  const compiler = await compile(
    `@import "tailwindcss";\n@theme inline { --color-ring: var(--ring); }\n:root { --ring: ${RING}; }`,
    {
      loadStylesheet: async (id) => {
        if (id !== "tailwindcss") throw new Error(`Unexpected stylesheet import: ${id}`);
        return { path, base: process.cwd(), content: readFileSync(path, "utf8") };
      },
    },
  );
  return compiler.build(classes);
}

async function open(
  engine: string,
  touch = false,
): Promise<{ context: BrowserContext; page: Page; cdp: CDPSession | null }> {
  const context = await browsers[engine]!.newContext(
    touch ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {},
  );
  const page = await context.newPage();
  await page.setContent(
    '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><body><div id="root"></div></body>',
  );
  await page.addScriptTag({ content: script });
  await page.locator("[data-kit-tab=Labels]").waitFor();
  await page.addStyleTag({ content: await css(page) });
  const cdp = engine === "chromium" ? await context.newCDPSession(page) : null;
  return { context, page, cdp };
}

const kit = (name: string) => `[data-kit-tab=${name}]`;

/** The focused tab and whether its ring renders, once the trigger's transition has settled. */
const focused = (page: Page) =>
  page.evaluate(async (ring) => {
    await Promise.all(
      (document.activeElement?.getAnimations() ?? []).map((animation) => animation.finished),
    );
    const el = document.activeElement as HTMLElement | null;
    return {
      tab: el?.dataset.kitTab ?? el?.dataset.radixTab ?? null,
      ring: el ? getComputedStyle(el).boxShadow.includes(ring) : false,
    };
  }, RING);

/** Waits (the machine may be loaded) until `tab` holds focus, then reports it. */
async function focusedOn(page: Page, tab: string) {
  await page
    .waitForFunction(
      (name) => {
        const el = document.activeElement as HTMLElement | null;
        return (el?.dataset.kitTab ?? el?.dataset.radixTab) === name;
      },
      tab,
      { timeout: 5000 },
    )
    .catch(() => {});
  return focused(page);
}

const centre = async (page: Page, selector: string) => {
  const box = (await page.locator(selector).boundingBox())!;
  return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
};

const mouseGestures: [string, (page: Page) => Promise<void>][] = [
  [
    "a middle-click",
    async (page) => {
      const { x, y } = await centre(page, kit("Folders"));
      await page.mouse.move(x, y);
      await page.mouse.down({ button: "middle" });
      await page.mouse.up({ button: "middle" });
    },
  ],
  ["a Ctrl-click", (page) => page.click(kit("Folders"), { modifiers: ["Control"] })],
];

for (const engine of ["chromium", "firefox"]) {
  describe(`tab focus ring in ${engine}`, () => {
    test("a click then ArrowRight renders the ring on the next tab", async () => {
      const { context, page } = await open(engine);
      try {
        await page.click(kit("Labels"));
        expect((await focusedOn(page, "Labels")).tab).toBe("Labels");
        await page.keyboard.press("ArrowRight");
        expect(await focusedOn(page, "Presets")).toEqual({ tab: "Presets", ring: true });
      } finally {
        await context.close();
      }
    }, 30_000);

    test("a click shows no ring, though Radix's own trigger matches :focus-visible", async () => {
      const { context, page } = await open(engine);
      try {
        await page.click("[data-radix-tab=Presets]");
        await focusedOn(page, "Presets");
        expect(await page.evaluate(() => document.activeElement!.matches(":focus-visible"))).toBe(
          true,
        );
        await page.click(kit("Presets"));
        expect(await focusedOn(page, "Presets")).toEqual({ tab: "Presets", ring: false });
        await page.click(kit("Folders"));
        expect(await focusedOn(page, "Folders")).toEqual({ tab: "Folders", ring: false });
      } finally {
        await context.close();
      }
    }, 30_000);

    test("Tab in from outside renders the ring", async () => {
      const { context, page } = await open(engine);
      try {
        await page.focus("[data-outside]");
        await page.keyboard.press("Tab");
        expect(await focusedOn(page, "Labels")).toEqual({ tab: "Labels", ring: true });
      } finally {
        await context.close();
      }
    }, 30_000);

    test("a middle-click on the selected tab, then Tab in from outside, renders the ring", async () => {
      const { context, page } = await open(engine);
      try {
        await page.focus("[data-outside]");
        const { x, y } = await centre(page, kit("Labels"));
        await page.mouse.move(x, y);
        await page.mouse.down({ button: "middle" });
        await page.mouse.up({ button: "middle" });
        await page.focus("[data-outside]");
        await page.keyboard.press("Tab");
        expect(await focusedOn(page, "Labels")).toEqual({ tab: "Labels", ring: true });
      } finally {
        await context.close();
      }
    }, 30_000);

    test("a Ctrl-click on the selected tab, then Shift+Tab in from the next control, renders the ring", async () => {
      const { context, page } = await open(engine);
      try {
        await page.click(kit("Labels"), { modifiers: ["Control"] });
        await page.focus("[data-after]");
        await page.keyboard.press("Shift+Tab");
        expect(await focusedOn(page, "Labels")).toEqual({ tab: "Labels", ring: true });
      } finally {
        await context.close();
      }
    }, 30_000);

    test("Tab back in after a click on a tab renders the ring", async () => {
      const { context, page } = await open(engine);
      try {
        await page.click(kit("Presets"));
        expect(await focusedOn(page, "Presets")).toEqual({ tab: "Presets", ring: false });
        await page.click("[data-outside]");
        await page.keyboard.press("Tab");
        // Radix's roving group reads the earlier click as this focus's cause and keeps focus on the
        // list itself; the next Tab reaches the tab.
        if (await page.evaluate(() => document.activeElement?.getAttribute("role") === "tablist"))
          await page.keyboard.press("Tab");
        expect(await focusedOn(page, "Presets")).toEqual({ tab: "Presets", ring: true });
      } finally {
        await context.close();
      }
    }, 30_000);

    for (const [name, gesture] of mouseGestures) {
      test(`${name} focuses nothing, and ArrowRight after it renders the ring`, async () => {
        const { context, page } = await open(engine);
        try {
          await page.click(kit("Labels"));
          await focusedOn(page, "Labels");
          await page.keyboard.press("ArrowRight");
          expect(await focusedOn(page, "Presets")).toEqual({ tab: "Presets", ring: true });
          await gesture(page);
          expect((await focused(page)).tab).toBe("Presets");
          await page.keyboard.press("ArrowRight");
          expect(await focusedOn(page, "Folders")).toEqual({ tab: "Folders", ring: true });
        } finally {
          await context.close();
        }
      }, 30_000);
    }
  });
}

// Real touch needs Chromium's CDP input.
describe("tab focus ring after touch in chromium", () => {
  for (const [name, gesture] of [
    [
      "a touch drag of 36px",
      async (page: Page, cdp: CDPSession) => {
        const { x, y } = await centre(page, kit("Folders"));
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
        for (let step = 1; step <= 4; step++)
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchMove",
            touchPoints: [{ x: x + step * 9, y }],
          });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      },
    ],
    [
      "a two-finger tap",
      async (page: Page, cdp: CDPSession) => {
        const { x, y } = await centre(page, kit("Folders"));
        const points = [
          { x, y, id: 1 },
          { x: x + 4, y, id: 2 },
        ];
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: points });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      },
    ],
  ] as const) {
    test(`${name} focuses nothing, and ArrowRight after it renders the ring`, async () => {
      const { context, page, cdp } = await open("chromium", true);
      try {
        await page.tap(kit("Labels"));
        await focusedOn(page, "Labels");
        await page.keyboard.press("ArrowRight");
        expect(await focusedOn(page, "Presets")).toEqual({ tab: "Presets", ring: true });
        await gesture(page, cdp!);
        await page.waitForTimeout(400);
        expect((await focused(page)).tab).toBe("Presets");
        await page.keyboard.press("ArrowRight");
        expect(await focusedOn(page, "Folders")).toEqual({ tab: "Folders", ring: true });
      } finally {
        await context.close();
      }
    }, 30_000);
  }
});

/**
 * The theme hides bb's background activity card and its Active child threads
 * card in the prompt stack (workaround monokai/hide-prompt-stack-activity), and
 * nothing else. The fixtures are bb 0.51.0 prompt stacks with their text
 * replaced and t3-composer's stamps removed. From live: `own` holds a
 * Background commands card, `captain` a Background activity card and an
 * Active child threads card, each beside plugin cards (Captain, Source
 * Control) and the thread context card. From a test instance on the same bb:
 * `queue` adds the Queued messages card, and `question` is the pending
 * interaction stack, with a Question card beside Active child threads.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { chromium, type Browser } from "playwright";

const themeCss = await readFile(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");
const fixture = (name: string) =>
  readFile(new URL(`./fixtures/prompt-stack-0.51-${name}.html`, import.meta.url), "utf8");

const HIDDEN_LABELS = [
  "Background agents",
  "Background commands",
  "Background activity",
  "Child threads",
];

// The bb utilities the stack's layout depends on; the fixtures carry bb's
// class names but not bb's stylesheet.
const BB_LAYOUT_CSS = `
  .grid { display: grid; }
  .gap-2 { gap: 8px; }
  .contents { display: contents; }
  .empty\\:hidden:empty { display: none; }
  [data-promptbox-shell] > * + * { margin-top: 8px; }
  section { min-height: 32px; }
  [data-composer-stand-in] { height: 120px; }
`;

function page(stack: string, css: string): string {
  return `<!doctype html><html class="dark"><head><style>${BB_LAYOUT_CSS}</style><style>${css}</style></head>
<body>
  <div data-promptbox-shell="">${stack}<div data-composer-stand-in=""></div></div>
  <aside><section aria-label="Child threads" data-outside-stack="">Thread details list</section></aside>
</body></html>`;
}

setDefaultTimeout(30_000);
let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
});

interface Layout {
  hidden: string[];
  shown: string[];
  nestedHidden: number;
  outsideShown: boolean;
  composerTop: number;
}

/** Lays out `html`; `drop` removes those top-level cards first, as bb would render the stack without them. */
async function layout(html: string, width: number, drop: readonly string[] = []): Promise<Layout> {
  const ctx = await browser.newContext({ viewport: { width, height: 900 } });
  try {
    const p = await ctx.newPage();
    await p.setContent(html);
    return await p.evaluate((dropLabels) => {
      const stack = document.querySelector("[data-promptbox-shell] > div:first-child")!;
      for (const card of Array.from(stack.children)) {
        if (dropLabels.includes(card.getAttribute("aria-label") ?? "")) card.remove();
      }
      const display = (el: Element) => getComputedStyle(el).display;
      // Top-level cards: the grid's own sections and those in plugin mounts.
      const cards = [...stack.querySelectorAll(":scope > section, :scope > div > section")];
      const label = (el: Element) => el.getAttribute("aria-label") ?? "";
      const hiddenCards = cards.filter((el) => display(el) === "none" && el.childElementCount > 0);
      // Every section nested in a visible card stays as bb rendered it.
      const nested = cards
        .filter((card) => display(card) !== "none")
        .flatMap((card) => Array.from(card.querySelectorAll("section")));
      return {
        hidden: hiddenCards.map(label),
        shown: cards.filter((el) => display(el) !== "none").map(label),
        nestedHidden: nested.filter((el) => display(el) === "none").length,
        outsideShown: display(document.querySelector("[data-outside-stack]")!) !== "none",
        composerTop: document.querySelector("[data-composer-stand-in]")!.getBoundingClientRect()
          .top,
      };
    }, drop);
  } finally {
    await ctx.close();
  }
}

const CASES: ReadonlyArray<{ name: string; hidden: readonly string[] }> = [
  { name: "own", hidden: ["Background commands"] },
  { name: "captain", hidden: ["Background activity", "Child threads"] },
  { name: "queue", hidden: ["Background commands", "Child threads"] },
  { name: "question", hidden: ["Child threads"] },
];

describe("bb Monokai hides the background activity and Active child threads cards", () => {
  for (const { name, hidden } of CASES) {
    for (const width of [1280, 390]) {
      test(`${name} stack at ${width}px: hides exactly those cards and leaves no gap`, async () => {
        const stack = await fixture(name);
        const bare = await layout(page(stack, ""), width);
        const themed = await layout(page(stack, themeCss), width);
        expect(bare.hidden).toEqual([]);
        expect(themed.hidden).toEqual([...hidden]);
        // Every other card bb shows (plugin cards, thread context) still shows.
        expect(themed.shown).toEqual(bare.shown.filter((label) => !hidden.includes(label)));
        expect(themed.shown.length).toBeGreaterThan(0);
        expect(themed.nestedHidden).toBe(0);
        expect(themed.outsideShown).toBe(true);

        // The same stack without the two cards puts the composer at the same place.
        const absent = await layout(page(stack, themeCss), width, HIDDEN_LABELS);
        expect(absent.hidden).toEqual([]);
        expect(themed.composerTop).toBe(absent.composerTop);
      });
    }
  }

  test("each hidden label is one rule selector scoped to the stack grid's direct children", () => {
    for (const label of HIDDEN_LABELS) {
      expect(themeCss).toContain(
        `[data-promptbox-shell] > div:first-child > section[aria-label="${label}"]`,
      );
    }
  });
});

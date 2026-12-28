import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { installDom } from "@bb-plugins/testing";
import { chromium, type Browser } from "playwright";
import { mountToastTags } from "../app/toast-tags.ts";
import { BB_TOAST_CSS, bbToast, type BbToast } from "./bb-toast.ts";

installDom();
const ROW = "data-monokai-toast-row";
const SNOOZE: BbToast = { title: "Snoozed until tomorrow, 9:00 AM", actions: ["Undo"] };
const LONG = "Couldn’t save the file because the host went offline while writing it to disk";
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
let dispose = () => {};
afterEach(() => {
  dispose();
  document.body.replaceChildren();
});

function tagged(toast: BbToast): Element {
  dispose(); // A test may tag several toasts; one script runs at a time.
  document.body.innerHTML = `<ol data-sonner-toaster>${bbToast(toast)}</ol>`;
  dispose = mountToastTags({ signal: new AbortController().signal });
  return document.querySelector("li")!;
}

describe("the row tag", () => {
  const cases: [string, BbToast, string | null][] = [
    ["one action", SNOOZE, "plain"],
    ["one action, cut title", { ...SNOOZE, showMore: true }, "plain"],
    [
      "an error with one action",
      { title: "Failed", icon: "AlertCircle", actions: ["Retry"] },
      "tone",
    ],
    [
      "a button inside the title",
      { title: "Sent <button>Open</button>", actions: ["Undo"] },
      "plain",
    ],
    ["no action", { title: "Saved" }, null],
    ["no action, cut title", { title: LONG, showMore: true }, null],
    ["two actions", { title: "Draft restored", actions: ["Open", "Discard"] }, null],
    ["a description", { ...SNOOZE, description: "Until 9" }, null],
  ];
  for (const [name, toast, expected] of cases)
    test(name, () => expect(tagged(toast).getAttribute(ROW)).toBe(expected));

  test("follows an update in place, and disposal removes it", async () => {
    const toast = tagged(SNOOZE);
    // A failed snooze replaces its own toast with an error that has no action.
    const failed = document.createElement("ol");
    failed.innerHTML = bbToast({ title: "Couldn’t snooze", icon: "AlertCircle" });
    toast.replaceChildren(...failed.firstElementChild!.childNodes);
    await flush();
    expect(toast.hasAttribute(ROW)).toBe(false);
    failed.innerHTML = bbToast(SNOOZE);
    toast.replaceChildren(...failed.firstElementChild!.childNodes);
    await flush();
    expect(toast.hasAttribute(ROW)).toBe(true);
    dispose();
    expect(toast.hasAttribute(ROW)).toBe(false);
  });

  test("leaves another library's Sonner toast alone", () => {
    document.body.innerHTML = bbToast(SNOOZE).replace("bb-app-toast", "other-toast");
    dispose = mountToastTags({ signal: new AbortController().signal });
    expect(document.querySelector(`[${ROW}]`)).toBeNull();
  });
});

describe("the row layout", () => {
  let browser: Browser;
  let css: string;
  beforeAll(async () => {
    browser = await chromium.launch();
    css = await readFile(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");
  });
  afterAll(() => browser?.close());

  async function draw(toast: BbToast, phone: boolean) {
    const html = tagged(toast).outerHTML;
    const context = await browser.newContext({
      viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 },
      hasTouch: phone,
      isMobile: phone,
    });
    const page = await context.newPage();
    await page.setContent(
      `<!doctype html><html class="dark"><meta name="viewport" content="width=device-width"><style>${BB_TOAST_CSS}${css}</style><ol data-sonner-toaster>${html}</ol></html>`,
    );
    const seen = await page.evaluate(() => {
      const card = document.querySelector("[data-card]")!.getBoundingClientRect();
      const title = document.querySelector('[data-testid="app-toast-title"]')!;
      const parts = [title, ...document.querySelectorAll("button")].map((el) => {
        const box = el.getBoundingClientRect();
        return { left: box.left, right: box.right, middle: box.top + box.height / 2 };
      });
      // Every point of a button's 44px square must reach that button.
      const missed = [...document.querySelectorAll("button")].map((button) => {
        const box = button.getBoundingClientRect();
        const x = box.left + box.width / 2 - 22;
        const y = box.top + box.height / 2 - 22;
        let count = 0;
        for (let i = 0.5; i < 44; i++)
          for (let j = 0.5; j < 44; j++)
            if (!button.contains(document.elementFromPoint(x + i, y + j))) count++;
        return count;
      });
      return {
        middle: card.top + card.height / 2,
        end: card.right,
        parts,
        missed,
        ellipsis:
          title.scrollWidth > title.clientWidth &&
          getComputedStyle(title).textOverflow === "ellipsis",
        icon: document.querySelector("svg")!.getBoundingClientRect().width > 0,
      };
    });
    await context.close();
    return seen;
  }

  for (const phone of [false, true]) {
    const width = phone ? "390px" : "desktop";
    test(`${width}: every part sits on one centered line, in order`, async () => {
      for (const toast of [SNOOZE, { ...SNOOZE, title: LONG, showMore: true }]) {
        const { parts, middle, end, ellipsis } = await draw(toast, phone);
        for (const [i, part] of parts.entries()) {
          expect(part.middle).toBeCloseTo(middle, 0);
          expect(part.right).toBeLessThanOrEqual(parts[i + 1]?.left ?? end);
        }
        expect(ellipsis).toBe(toast.title === LONG);
      }
    });
  }

  test("390px: Show more, the action and the dismiss each own a 44px target", async () => {
    const { missed } = await draw({ ...SNOOZE, title: LONG, showMore: true }, true);
    expect(missed).toEqual([0, 0, 0]);
  });

  test("390px: a plain message gives its icon's room to the title, an error keeps it", async () => {
    expect((await draw(SNOOZE, true)).icon).toBe(false);
    expect((await draw({ ...SNOOZE, icon: "AlertCircle" }, true)).icon).toBe(true);
    expect((await draw(SNOOZE, false)).icon).toBe(true);
  });

  test("a description keeps the action on its own line", async () => {
    const { parts } = await draw({ ...SNOOZE, description: "Until 9" }, false);
    expect(parts[1]!.middle).toBeGreaterThan(parts[0]!.middle + 20);
  });
});

/** The web assets of the bb on this machine's PATH, or null, as on CI. */
function installedAssets(): string | null {
  try {
    const cli =
      process.env.BB_CLI ??
      execFileSync("sh", ["-c", "command -v bb"], { encoding: "utf8" }).trim();
    // <bb-app>/host-daemon/dist/bb
    const found = join(dirname(realpathSync(cli)), "../../app/dist/assets");
    return existsSync(found) ? found : null;
  } catch {
    return null;
  }
}
const assets = installedAssets();

// Fails after a bb upgrade that redraws the toast. Recapture bb-toast.ts from
// the new bb, then fix app/toast-tags.ts and the theme's toast rules.
test.skipIf(assets === null)("the installed bb still draws the captured toast", () => {
  const source = readdirSync(assets!)
    .filter((name) => name.endsWith(".js"))
    .map((name) => readFileSync(join(assets!, name), "utf8"))
    .find((text) => text.includes("app-toast-title"))!;
  expect(source).toBeDefined();
  // Only the toast's own code, so the same class elsewhere cannot stand in.
  const at = source.indexOf("app-toast-title");
  const toast = source.slice(at - 4000, at + 5000);

  // The compiled component builds the card's parts in this order, each parent
  // after the children it holds.
  const root = document.createElement("div");
  root.innerHTML = bbToast(SNOOZE);
  const [card, row, icon, column, titleRow, , details, buttons] = [
    ...root.querySelectorAll("div[class]"),
  ].map((el) => el.className);
  const built = [
    icon!,
    titleRow!,
    "app-toast-title",
    details!,
    "app-toast-description",
    buttons!,
    column!,
    "Dismiss notification",
    card!,
    row!,
    "bb-app-toast",
  ];
  const places = built.map((text) => toast.indexOf(text, toast.indexOf(icon!)));
  expect(built.filter((_, i) => places[i] === -1)).toEqual([]);
  expect(places).toEqual([...places].sort((a, b) => a - b));

  // "Show more" follows the text inside its own full-width wrapper.
  expect(toast).toMatch(/Show more[^]{0,200}className:`min-w-0 w-full`,children:\[/);
});

import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vite-plus/test";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { installDom } from "@bb-plugins/testing";
import { BB_TOAST_CSS, bbToast, type BbToast } from "@bb-plugins/testing/bb-toast";
import { chromium, type Browser } from "playwright-core";
import { createElement, type ReactElement } from "react";
import { mountToastTags } from "../app/toast-tags.ts";

installDom();
// React picks its DOM support at import, so the DOM comes first.
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");

const SNOOZE: BbToast = { title: "Snoozed until tomorrow, 9:00 AM", actions: ["Undo"] };
const FAILED: BbToast = { title: "Could not snooze", icon: "AlertCircle", actions: ["Retry"] };
const ARCHIVED: BbToast = { title: "Thread archived", description: "A thread", actions: ["Undo"] };
const LONG = "Couldn’t save the file because the host went offline while writing it to disk";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Draws a toast with React, then runs the script; `update` re-renders it in place. */
async function show(shape: BbToast) {
  const list = document.body.appendChild(document.createElement("ol"));
  const root = createRoot(list);
  const update = (next: BbToast) => {
    flushSync(() => root.render(bbToast(createElement as never, next) as ReactElement));
    return settle();
  };
  await update(shape);
  const dispose = mountToastTags({ signal: new AbortController().signal });
  cleanup.push(
    dispose,
    () => root.unmount(),
    () => list.remove(),
  );
  return { toast: list.querySelector("li")!, list, update, dispose };
}

/** Every tag on the toast and inside it, such as `toast-row=plain`. */
const tags = (toast: Element) =>
  [toast, ...toast.querySelectorAll("*")].flatMap((element) =>
    [...element.attributes]
      .filter(({ name }) => name.startsWith("data-monokai-"))
      .map(({ name, value }) => `${name.slice(13)}=${value}`),
  );
const parts = "row icon flat flat flat title flat flat action dismiss".split(" ");
const row = (kind: string) => [`toast-row=${kind}`, ...parts.map((part) => `toast-part=${part}`)];
const archived = ["archive-toast=", "archive-description="];

describe("the tags", () => {
  const cases: [string, BbToast, string[]][] = [
    ["one action", SNOOZE, row("plain")],
    ["an error with one action", FAILED, row("tone")],
    [
      "an error with bb's i in its title",
      { ...FAILED, title: createElement("svg", { "data-icon": "Info" } as never) },
      row("tone"),
    ],
    ["a button in the title", { ...SNOOZE, title: createElement("button") }, row("plain")],
    ["no action", { title: LONG, showMore: true }, []],
    ["two actions", { title: "Draft restored", actions: ["Open", "Discard"] }, []],
    ["a description", { ...SNOOZE, description: "Until 9" }, []],
    ["an archive confirmation", ARCHIVED, archived],
    ["one without a description", { ...ARCHIVED, description: "" }, ["archive-toast="]],
    ["an archived thread without Undo", { ...ARCHIVED, actions: ["Unarchive"] }, []],
  ];
  for (const [name, toast, expected] of cases)
    test(name, async () => expect(tags((await show(toast)).toast)).toEqual(expected));

  test("follow a toast React updates in place, until it leaves", async () => {
    const { toast, list, update, dispose } = await show(SNOOZE);
    const steps: [BbToast, string[]][] = [
      [FAILED, row("tone")],
      [ARCHIVED, archived],
      [{ ...FAILED, description: "The host is offline" }, []],
      [SNOOZE, row("plain")],
    ];
    for (const [next, expected] of steps) {
      await update(next);
      expect(tags(toast)).toEqual(expected);
    }
    toast.remove();
    await settle();
    expect(tags(toast)).toEqual([]);
    list.append(toast);
    await settle();
    expect(tags(toast)).toEqual(row("plain"));
    dispose();
    await update(FAILED);
    expect(tags(toast)).toEqual([]);
  });

  test("are worked out once per batch and written only when they change", async () => {
    const { toast, update } = await show(FAILED);
    const writes = vi.spyOn(Element.prototype, "setAttribute");
    const scans = vi.spyOn(toast, "querySelectorAll");
    // A new title, action and icon: three records in one batch, the same tags.
    await update({ title: "Could not wake", actions: ["Again"], icon: "AlertTriangle" });
    const written = writes.mock.calls.map(([name]) => name);
    writes.mockRestore();
    expect(written.filter((name) => name.startsWith("data-monokai"))).toEqual([]);
    expect(scans).toHaveBeenCalledTimes(1);
  });

  test("leave another library's Sonner toast alone", async () => {
    const { toast, list } = await show({ title: "Saved" });
    const other = toast.cloneNode(true) as Element;
    other.className = "other-toast";
    other.append(document.createElement("button"));
    list.append(other);
    await settle();
    expect(tags(other)).toEqual([]);
    other.remove();
  });
});

describe("the row layout", () => {
  let browser: Browser;
  let desktopPage: Awaited<ReturnType<Browser["newPage"]>>;
  let phonePage: Awaited<ReturnType<Browser["newPage"]>>;
  const css = readFileSync(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");
  beforeAll(async () => {
    browser = await chromium.launch();
    const shell = `<!doctype html><html class="dark"><meta name="viewport" content="width=device-width"><style>${BB_TOAST_CSS}${css}</style><ol data-sonner-toaster></ol></html>`;
    desktopPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await desktopPage.setContent(shell);
    phonePage = await browser.newPage({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    await phonePage.setContent(shell);
  });
  afterAll(async () => {
    await browser?.close();
  });

  async function draw(shape: BbToast, phone: boolean, checkHits = false) {
    const { toast } = await show(shape);
    const page = phone ? phonePage : desktopPage;
    return page.evaluate(
      ({ html, checkHits }) => {
        const list = document.querySelector("ol")!;
        list.innerHTML = html;
        const box = (el: Element) => {
          const { left, right, top, height, width } = el.getBoundingClientRect();
          return { left, right, width, middle: top + height / 2 };
        };
        const buttons = [...list.querySelectorAll("button")];
        const title = list.querySelector('[data-testid="app-toast-title"]')!;
        return {
          card: box(list.querySelector(".card")!),
          icon: box(list.querySelector("svg")!),
          texts: [title, ...buttons].map(box),
          // Every point of a button's 44px square must reach that button.
          missed: checkHits
            ? buttons.map((button) => {
                const { left, width, middle } = box(button);
                let count = 0;
                for (let x = left + width / 2 - 21.5; x < left + width / 2 + 22; x++)
                  for (let y = middle - 21.5; y < middle + 22; y++)
                    if (!button.contains(document.elementFromPoint(x, y))) count++;
                return count;
              })
            : [],
          ellipsis:
            title.scrollWidth > title.clientWidth &&
            getComputedStyle(title).textOverflow === "ellipsis",
        };
      },
      { html: toast.outerHTML, checkHits },
    );
  }

  for (const phone of [false, true])
    for (const toast of [SNOOZE, FAILED, { ...FAILED, title: LONG, showMore: true }])
      test(`${phone ? "390px" : "desktop"}: one centered line, "${toast.title}"`, async () => {
        const { card, icon, texts, ellipsis } = await draw(toast, phone);
        // A phone gives a plain message's icon room to the title.
        expect(icon.width).toBe(phone && toast === SNOOZE ? 0 : 16);
        const line = icon.width > 0 ? [icon, ...texts] : texts;
        for (const [i, part] of line.entries()) {
          expect(part.middle).toBeCloseTo(card.middle, 1);
          expect(part.left).toBeGreaterThanOrEqual(line[i - 1]?.right ?? card.left);
        }
        expect(line.at(-1)!.right).toBeLessThan(card.right);
        expect(ellipsis).toBe(toast.title === LONG);
      });

  for (const action of ["OK", "Open settings"])
    test(`390px: Show more, "${action}" and the dismiss each own a 44px target`, async () => {
      const { missed } = await draw({ title: LONG, showMore: true, actions: [action] }, true, true);
      expect(missed).toEqual([0, 0, 0]);
    });

  test("Sonner wrappers stay bare around bb's toast card", async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    try {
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
      expect(await page.locator("#card").evaluate((el) => getComputedStyle(el).boxShadow)).not.toBe(
        "none",
      );
      await page.locator("li").evaluate((el) => el.setAttribute("data-monokai-archive-toast", ""));
      expect(await page.getByTestId("app-toast-title").isVisible()).toBe(true);
    } finally {
      await page.close();
    }
  });

  test("single-row toast centers its icon and title beside the dismiss control", async () => {
    const page = await browser.newPage();
    try {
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
        for (let y = 0.5; y < 44; y++)
          for (let x = 0.5; x < 44; x++)
            if (!button.contains(document.elementFromPoint(left + x, top + y))) count++;
        return count;
      });
      expect(misses).toBe(0);
    } finally {
      await page.close();
    }
  });
});

// The bb on this machine, <bb-app>/host-daemon/dist/bb; CI has none.
const onPath = (process.env.PATH ?? "").split(":").map((dir) => join(dir, "bb"));
const cli = process.env.BB_CLI ?? onPath.find(existsSync);
const assets = cli ? join(dirname(realpathSync(cli)), "../../app/dist/assets") : "";

// Fails after a bb upgrade that drops a hook the script or the theme selects.
// Recapture packages/testing/src/bb-toast.ts from the new bb, then fix both.
test.skipIf(!existsSync(assets))(
  "the installed bb still has the hooks the toast script needs",
  () => {
    const files = readdirSync(assets)
      .filter((name) => name.endsWith(".js"))
      .map((name) => readFileSync(join(assets, name), "utf8"));
    const source = files.find((text) => text.includes("app-toast-title"))!;
    expect(source).toBeDefined();
    // Only the toast's own code, so the same string elsewhere cannot stand in.
    const at = source.indexOf("app-toast-title");
    const toast = source.slice(at - 4000, at + 4000);
    const hooks = ["app-toast-title", "app-toast-description", "Dismiss notification", "Show more"];
    expect([...hooks, "bb-app-toast"].filter((hook) => !toast.includes(hook))).toEqual([]);
    expect(toast).toMatch(/case[`"' ]+message[`"']:\s*return[`"' ]+Info[`"']/);
    expect(source).toMatch(/[`"']data-icon[`"']:/);
  },
);

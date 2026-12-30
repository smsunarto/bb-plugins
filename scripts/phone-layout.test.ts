/**
 * Renders small phone-sized fixtures in Chromium, with touch and a coarse
 * pointer, and checks what phoneLayoutIssues reports. Each defect fixture is
 * shaped like the Tasks list that shipped with it (BBP backlog, 2026-11-30).
 */
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { chromium, type Browser, type Page } from "playwright-core";
import {
  parsePhoneLayoutArgs,
  phoneLayoutScript,
  pluginLayoutRoots,
  uniqueIssues,
  type PhoneLayoutIssue,
} from "./phone-layout";

let browser: Browser;
let page: Page;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 440, height: 956 },
    deviceScaleFactor: 3,
    hasTouch: true,
    isMobile: true,
  });
  page = await context.newPage();
});

afterAll(async () => {
  await browser.close();
});

async function issuesIn(body: string): Promise<PhoneLayoutIssue[]> {
  await page.setContent(`<style>
    * { box-sizing: border-box; margin: 0; }
    .row { display: flex; align-items: center; min-height: 36px; border-bottom: 1px solid #444; }
    .control { height: 44px; min-width: 44px; }
    .filled { background: #333; border: 0; }
    .ghost { background: transparent; border: 1px solid transparent; }
  </style><div data-bb-plugin="fixture">${body}</div>`);
  return fixtureIssues();
}

async function fixtureIssues(): Promise<PhoneLayoutIssue[]> {
  const json = await page.evaluate<string>(phoneLayoutScript('[data-bb-plugin="fixture"]'));
  return JSON.parse(json) as PhoneLayoutIssue[];
}

describe("phoneLayoutIssues", () => {
  test("checks the matching host-rendered plugin settings page, including labels marked up as prose", async () => {
    await page.setContent(`<main data-page-scroll-viewport>
      <a style="display:block;height:44px" href="/settings/plugins/example?view=installed">Plugin details</a>
      <header><button role="switch" style="width:28px;height:16px"></button></header>
      <div data-settings-anchor="Local server">
        <div data-control-placement="trailing" style="width:130px">
          <div>
            <div><p>Enable the local server on each machine</p></div>
            <p>Provides annotation tools outside of bb.</p>
          </div>
        </div>
      </div>
    </main>`);
    const issues = async (id: string) =>
      JSON.parse(
        await page.evaluate<string>(phoneLayoutScript(pluginLayoutRoots(id))),
      ) as PhoneLayoutIssue[];
    expect((await issues("example")).map((issue) => issue.kind)).toEqual(["target", "wrap"]);
    expect(await issues("exam")).toEqual([]);
  });

  test("checks the live link, not the inert copy of the same preview", async () => {
    const issues = await issuesIn(`
      <div inert><a href="#note">Preview</a></div>
      <div><a href="#note">Read more</a></div>
    `);
    expect(issues.map((issue) => issue.element)).toEqual(['a "Read more"']);
  });

  test("ignores a fully clipped form proxy but still checks its trigger and visible selects", async () => {
    const issues = await issuesIn(`
      <button role="combobox" style="height:32px">Review mode</button>
      <select aria-hidden="true" tabindex="-1" style="position:absolute;width:1px;height:1px;clip:rect(0,0,0,0)"></select>
      <select aria-label="Visible" tabindex="-1" aria-hidden="true" style="height:32px"></select>
    `);
    expect(issues.filter((issue) => issue.kind === "target").map((issue) => issue.element)).toEqual(
      ['button "Review mode"', 'select "Visible"'],
    );
  });

  test("reports a filled control flush against its row's divider", async () => {
    const issues = await issuesIn(
      `<div class="row"><button class="control ghost">All</button><button class="control filled">Backlog</button></div>`,
    );
    expect(issues.map(({ kind, element }) => `${kind} ${element}`)).toEqual([
      'flush button "Backlog"',
    ]);
  });

  test("accepts the same row once it pads the control off the divider", async () => {
    expect(
      await issuesIn(
        `<div class="row" style="padding-block: 4px"><button class="control filled">Backlog</button></div>`,
      ),
    ).toEqual([]);
  });

  test("reports a control taller than a row that does not grow to hold it", async () => {
    const issues = await issuesIn(
      `<div class="row" style="height: 36px; border: 0"><button class="control filled">Labels</button></div>`,
    );
    expect(issues).toEqual([
      {
        kind: "spill",
        element: 'button "Labels"',
        detail: '4 px outside div "Labels", which is 36 px tall',
      },
    ]);
  });

  test("follows a control out through a clipping wrapper that is itself too tall for its row", async () => {
    const issues = await issuesIn(`
      <div class="row" style="display: grid; grid-template-rows: 36px; height: 36px; border: 0">
        <span style="overflow: hidden; align-self: center"><button class="control filled">bug</button></span>
      </div>`);
    expect(issues.map(({ kind, element }) => `${kind} ${element}`)).toEqual(['spill button "bug"']);
  });

  test("checks rows inside a fixed viewer without treating its empty portal as a row", async () => {
    const issues = await issuesIn(`
      <div style="height:0">
        <div role="dialog" style="position:fixed; inset:0; overflow:hidden">
          <button class="control">Close</button>
          <div class="row" style="height:36px; border:0"><button class="control">Spill</button></div>
        </div>
      </div>`);
    expect(issues.map(({ kind, element }) => `${kind} ${element}`)).toEqual([
      'spill button "Spill"',
    ]);
  });

  test("reports a tap target under 44 px unless a pseudo-element hit area covers it", async () => {
    const issues = await issuesIn(`
      <style>.hit { position: relative } .hit::after { content: ""; position: absolute; inset: -13px; }</style>
      <div style="display: flex; gap: 24px; padding: 24px">
        <button class="ghost" style="width: 20px; height: 20px" aria-label="Small"></button>
        <button class="ghost hit" style="width: 20px; height: 20px" aria-label="Expanded"></button>
      </div>`);
    expect(issues).toEqual([
      { kind: "target", element: 'button "Small"', detail: "tap target 20×20 px, under 44×44" },
    ]);
  });

  test("counts only the hit area available inside a clipped toolbar", async () => {
    const issues = await issuesIn(`
      <style>
        .bar { display: flex; align-items: center; height: 36px; padding-inline: 16px; overflow-x: auto; }
        .icon { position: relative; width: 24px; height: 24px; border: 1px solid transparent; }
        .icon::after { content: ""; position: absolute; inset: -11px; }
        .inert::after { pointer-events: none; }
      </style>
      <div class="bar"><span><button class="icon" aria-label="Clipped"></button></span></div>
      <div class="bar" style="height: 48px"><button class="icon" aria-label="Fits"></button></div>
      <div style="display: flex; justify-content: center; width: 32px; overflow: hidden; padding-block: 12px">
        <button class="icon" aria-label="Narrow"></button>
      </div>
      <button class="icon inert" aria-label="Decoration"></button>`);
    expect(issues.filter((issue) => issue.kind === "target")).toEqual([
      { kind: "target", element: 'button "Clipped"', detail: "tap target 44×36 px, under 44×44" },
      { kind: "target", element: 'button "Narrow"', detail: "tap target 32×44 px, under 44×44" },
      {
        kind: "target",
        element: 'button "Decoration"',
        detail: "tap target 24×24 px, under 44×44",
      },
    ]);
  });

  test("reports a raw CSS color name painted as a pure primary", async () => {
    const issues = await issuesIn(`
      <span style="display: inline-block; width: 10px; height: 10px; background: blue"></span>
      <span style="display: inline-block; width: 10px; height: 10px; background: steelblue"></span>`);
    expect(issues.map(({ kind, detail }) => `${kind}: ${detail}`)).toEqual([
      'named-color: background is CSS "blue" (rgb(0, 0, 255)); use a theme token or palette color',
    ]);
  });

  test("ignores floating controls and anything outside the plugin's root", async () => {
    expect(
      await issuesIn(`
        <div class="row" style="position: relative; height: 36px">
          <button class="control filled" style="position: absolute; bottom: -20px">New task</button>
        </div>`),
    ).toEqual([]);
    await page.setContent(`<button style="width: 10px; height: 10px; background: blue"></button>`);
    expect(await fixtureIssues()).toEqual([]);
  });
});

describe("wrap", () => {
  const long = "Phone: keep titles and labels on one line across every plugin surface";

  test("reports a title or control whose text wraps to a second line", async () => {
    const issues = await issuesIn(`
      <div style="width: 200px">
        <h2>${long}</h2>
        <button class="control ghost" style="width: 200px">${long}</button>
      </div>`);
    expect(issues.map(({ kind, element }) => `${kind} ${element.split(" ")[0]}`)).toEqual([
      "wrap h2",
      "wrap button",
    ]);
  });

  test("counts a name split by <wbr> or inline spans as one run of text", async () => {
    const issues = await issuesIn(`
      <div style="width: 160px">
        <h3 style="overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow-wrap: anywhere">
          <span>scott/<wbr>refactor-the-onboarding-verification-flow</span>
        </h3>
      </div>`);
    expect(issues.map(({ kind, detail }) => `${kind} ${detail.split(";")[0]}`)).toEqual([
      'wrap "scott/refactor-the-onboarding-verificati" wraps to 2 lines',
    ]);
  });

  test("accepts truncated, clamped, and fitting labels", async () => {
    expect(
      await issuesIn(`
        <div style="width: 200px">
          <h2 style="overflow: hidden; white-space: nowrap; text-overflow: ellipsis">${long}</h2>
          <h3 style="overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 1">${long}</h3>
          <span data-slot="badge">Draft</span>
        </div>`),
    ).toEqual([]);
  });

  test("lets a link inside prose wrap with it", async () => {
    expect(
      await issuesIn(`<p style="width: 200px">See <a href="#">${long}</a> for details.</p>`),
    ).toEqual([]);
  });

  test("lets a row of badges flow onto a second row", async () => {
    const badge = (name: string) =>
      `<span data-slot="badge" style="display: inline-flex; white-space: nowrap">${name}</span> `;
    expect(
      await issuesIn(
        `<div style="width: 160px">${["onboarding", "reliability", "phone", "labels"].map(badge).join("")}</div>`,
      ),
    ).toEqual([]);
  });

  test("lets a description inside a control wrap", async () => {
    expect(
      await issuesIn(`
        <button class="control ghost" style="width: 200px; height: auto">
          <span style="display: block; white-space: nowrap; overflow: hidden">Reload</span>
          <p>${long}</p>
        </button>`),
    ).toEqual([]);
  });

  test("lists other wrapped text as wrap? only when asked", async () => {
    const body = `<div style="width: 200px"><div>${long}</div></div>`;
    expect(await issuesIn(body)).toEqual([]);
    await page.setContent(`<div data-bb-plugin="fixture">${body}</div>`);
    const json = await page.evaluate<string>(phoneLayoutScript('[data-bb-plugin="fixture"]', true));
    const issues = JSON.parse(json) as PhoneLayoutIssue[];
    expect(issues.map(({ kind }) => kind)).toEqual(["wrap?"]);
  });
});

describe("clip", () => {
  const long = "verify-Customer Onboarding Platform Reliability Workstream";

  test("reports text cut off with no ellipsis or fade", async () => {
    const issues = await issuesIn(
      `<button class="control ghost" style="width: 160px; overflow: hidden; white-space: nowrap">${long}</button>`,
    );
    expect(issues.map(({ kind, detail }) => `${kind} ${detail}`)).toEqual([
      'clip "verify-Customer Onboarding Platform Reli" is cut off with no ellipsis or fade; truncate it',
    ]);
  });

  test("reports text that runs out of the card it is drawn in", async () => {
    const issues = await issuesIn(`
      <div style="width: 160px; overflow-x: auto">
        <div class="filled" style="width: 140px"><span style="white-space: nowrap">${long}</span></div>
      </div>`);
    expect(issues.map(({ kind }) => kind)).toEqual(["clip"]);
  });

  test("accepts an ellipsis, a fade, and a scroll region", async () => {
    expect(
      await issuesIn(`
        <div style="width: 160px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis">${long}</div>
        <div style="width: 160px; overflow: hidden; white-space: nowrap; mask-image: linear-gradient(90deg, #000 80%, transparent)">${long}</div>
        <div style="width: 160px; overflow-x: auto; white-space: nowrap">${long}</div>`),
    ).toEqual([]);
  });

  const heading = "Onboarding Platform";
  const clipped = "width: 150px; overflow: hidden; white-space: nowrap";

  test("reports a heading its own narrow box cuts off", async () => {
    const issues = await issuesIn(`<h2 style="${clipped}">${heading}</h2>`);
    expect(issues.map(({ kind, element }) => `${kind} ${element}`)).toEqual([
      `clip h2 "${heading}"`,
    ]);
  });

  test("accepts a size that a truncated name pushes past its ellipsis", async () => {
    // A treemap tile: "name · size" in one ellipsis line inside a clipped tile.
    const issues = await issuesIn(`
      <div style="width: 200px; overflow: hidden">
        <span style="display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis">
          ${heading}<span> · 75 · 88%</span>
        </span>
      </div>`);
    expect(issues).toEqual([]);
  });

  test("reports a heading that fits its own box but an ancestor cuts off", async () => {
    const issues = await issuesIn(`
      <div style="width: 150px; overflow: hidden">
        <h2 style="width: 440px; overflow: hidden; white-space: nowrap">${heading}</h2>
      </div>`);
    expect(issues.map(({ kind, element }) => `${kind} ${element}`)).toEqual([
      `clip div "${heading}"`,
    ]);
    // An ellipsis on the outer box draws nothing on a block child's text.
    const ellipsis = await issuesIn(`
      <div style="width: 150px; overflow: hidden; text-overflow: ellipsis">
        <h2 style="width: 440px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis">${heading}</h2>
      </div>`);
    expect(ellipsis.map(({ kind }) => kind)).toEqual(["clip"]);
    const faded = "mask-image: linear-gradient(90deg, #000 80%, transparent)";
    expect(
      await issuesIn(`
        <div style="width: 150px; overflow: hidden; ${faded}">
          <h2 style="width: 440px; overflow: hidden; white-space: nowrap">${heading}</h2>
        </div>`),
    ).toEqual([]);
  });

  test("reports a heading cut off by more than 2,000 px", async () => {
    const issues = await issuesIn(`<h2 style="${clipped}">${"Workstream ".repeat(40)}</h2>`);
    const overflow = await page.evaluate(() => {
      const h2 = document.querySelector("h2")!;
      return h2.scrollWidth - h2.clientWidth;
    });
    expect(overflow).toBeGreaterThan(2000);
    expect(issues.map(({ kind }) => kind)).toEqual(["clip"]);
  });

  test("reports an editable title cut off at rest, but not while it is being edited", async () => {
    const issues = await issuesIn(`
      <h2 contenteditable style="${clipped}">${heading}</h2>
      <div role="textbox" contenteditable aria-label="Task title" style="${clipped}">${heading} Reliability</div>`);
    expect(issues.map(({ kind, element }) => `${kind} ${element}`)).toEqual([
      `clip h2 "${heading}"`,
      'clip div "Task title"',
    ]);
    await page.focus("h2");
    expect((await fixtureIssues()).map(({ element }) => element)).toEqual(['div "Task title"']);
  });
});

describe("uniqueIssues", () => {
  test("keeps separate issues when the element and detail join to the same text", () => {
    const first: PhoneLayoutIssue = {
      kind: "clip",
      element: 'button "a"',
      detail: '"b" "c" is cut off',
    };
    const second = { ...first, element: 'button "a" "b"', detail: '"c" is cut off' };
    expect(uniqueIssues([first, second, { ...first }])).toEqual([first, second]);
  });

  test("keeps one copy of an issue that nested plugin roots both report", () => {
    const issue: PhoneLayoutIssue = { kind: "target", element: "button", detail: "small" };
    expect(uniqueIssues([issue, { ...issue }, { ...issue, kind: "spill" }])).toHaveLength(2);
  });
});

describe("parsePhoneLayoutArgs", () => {
  test("does not use the next flag as the session or plugin name", () => {
    expect(() => parsePhoneLayoutArgs(["--session", "--plugin", "dotfiles"])).toThrow("Usage");
    expect(() => parsePhoneLayoutArgs(["--plugin", "--json", "--session", "run"])).toThrow("Usage");
  });

  test("needs a session and a plugin", () => {
    expect(parsePhoneLayoutArgs(["--session", "s", "--plugin", "scott-tasks"])).toEqual({
      session: "s",
      plugin: "scott-tasks",
      json: false,
      allWraps: false,
    });
    expect(() => parsePhoneLayoutArgs(["--session", "s"])).toThrow("Usage");
  });
});

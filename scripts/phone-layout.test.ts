/**
 * Renders small phone-sized fixtures in Chromium, with touch and a coarse
 * pointer, and checks what phoneLayoutIssues reports. Each defect fixture is
 * shaped like the Tasks list that shipped with it (BBP backlog, 2026-11-30).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chromium, type Browser, type Page } from "playwright";
import {
  parsePhoneLayoutArgs,
  phoneLayoutScript,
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

  test("reports a tap target under 44 px unless a pseudo-element hit area covers it", async () => {
    const issues = await issuesIn(`
      <style>.hit { position: relative } .hit::after { content: ""; position: absolute; inset: -12px; }</style>
      <div style="display: flex; gap: 24px; padding: 24px">
        <button class="ghost" style="width: 20px; height: 20px" aria-label="Small"></button>
        <button class="ghost hit" style="width: 20px; height: 20px" aria-label="Expanded"></button>
      </div>`);
    expect(issues).toEqual([
      { kind: "target", element: 'button "Small"', detail: "tap target 20×20 px, under 44×44" },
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

describe("uniqueIssues", () => {
  test("keeps one copy of an issue that nested plugin roots both report", () => {
    const issue: PhoneLayoutIssue = { kind: "target", element: "button", detail: "small" };
    expect(uniqueIssues([issue, { ...issue }, { ...issue, kind: "spill" }])).toHaveLength(2);
  });
});

describe("parsePhoneLayoutArgs", () => {
  test("needs a session and a plugin", () => {
    expect(parsePhoneLayoutArgs(["--session", "s", "--plugin", "scott-tasks"])).toEqual({
      session: "s",
      plugin: "scott-tasks",
      json: false,
    });
    expect(() => parsePhoneLayoutArgs(["--session", "s"])).toThrow("Usage");
  });
});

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
});

describe("parsePhoneLayoutArgs", () => {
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

/**
 * Lays the dev server rows out in Chromium, where jsdom has no layout: a server's port is always
 * in view, beside a long command, on a phone and in bb's context card.
 */
import { afterAll, afterEach, beforeAll, expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import { pageCss } from "@bb-plugins/testing/page-css";
import { chromium, type Browser, type Page } from "playwright-core";
import type { ReactNode } from "react";

installDom();
const { cleanup } = await import("@testing-library/react");
const { installTestPluginRuntime, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { DevServersCardRows, DevServersInfoRow } = await import("./dev-servers-row.tsx");
const { queryClient } = await import("../query.ts");
const { QueryClientProvider } = await import("@tanstack/react-query");

let browser: Browser;
let phonePage: Page;
let desktopPage: Page;
const cssByHtml = new Map<string, Promise<string>>();
const cachedCss = (html: string) => {
  let css = cssByHtml.get(html);
  if (!css) {
    css = pageCss(html);
    cssByHtml.set(html, css);
  }
  return css;
};
beforeAll(async () => {
  browser = await chromium.launch();
  phonePage = await browser.newPage({
    viewport: { width: 390, height: 400 },
    hasTouch: true,
    isMobile: true,
  });
  desktopPage = await browser.newPage({ viewport: { width: 1280, height: 400 } });
});
afterAll(() => browser.close());
afterEach(() => {
  cleanup();
  queryClient.clear();
});

// The harness draws bb's rows without their layout, so these carry the classes of bb 0.52.1's
// ThreadContextCardRow and DetailRow.
const bb = (
  globalThis as unknown as {
    __bbPluginRuntime: { pluginSdkApp: Record<string, unknown> };
  }
).__bbPluginRuntime.pluginSdkApp;
bb["experimental_ThreadContextCardRow"] = (row: Record<string, ReactNode>) => (
  <div className="relative flex h-6.5 w-full min-w-0 items-center rounded-md max-md:pointer-coarse:h-9">
    <button
      type="button"
      className="flex h-full min-w-0 flex-1 items-center gap-2 px-2 text-left text-xs"
    >
      <span className="flex size-3.5 shrink-0 items-center justify-center max-md:pointer-coarse:size-4">
        {row["leading"]}
      </span>
      <span className="min-w-0 flex-1 truncate">{row["label"]}</span>
      {row["trailing"] === undefined ? null : (
        <span className="ml-auto flex shrink-0 items-center gap-1 text-xs">{row["trailing"]}</span>
      )}
    </button>
    <span className="absolute inset-y-0 right-0 flex items-center px-1 opacity-0 pointer-coarse:static pointer-coarse:opacity-100">
      {row["action"]}
    </span>
  </div>
);
bb["experimental_DetailRow"] = ({ label, children }: Record<string, ReactNode>) => (
  <div className="grid grid-cols-[96px_minmax(0,1fr)] gap-x-3 py-0.5 max-md:grid-cols-[120px_minmax(0,1fr)]">
    <dt className="m-0 text-xs leading-5">{label}</dt>
    <dd className="m-0 min-w-0 text-xs leading-5">{children}</dd>
  </div>
);

const SERVER = {
  port: 49152,
  pid: 4321,
  url: "http://localhost:49152",
  command: "node ./node_modules/.bin/vite --host 0.0.0.0 --port 49152 --strictPort --clearScreen",
};
const THREAD = { id: "thr_1", projectId: "proj_1", environment: { id: "env_1" } };

const card = () => (
  <QueryClientProvider client={queryClient}>
    <DevServersCardRows threadId="thr_1" environmentId="env_1" />
  </QueryClientProvider>
);
const info = () => <DevServersInfoRow threadId="thr_1" projectId="proj_1" environment={null} />;

// bb's card is 288px wide with 8px of padding on each side, and as much around its rows. On a phone
// the Info tab is a panel that slides over all but 54px of the screen, with 16px of padding.
const phone = (screen: number) => ({
  viewport: { width: screen, height: 400 },
  hasTouch: true,
  isMobile: true,
});
const desktop = { viewport: { width: 1280, height: 400 } };
const layouts = [
  { name: "the context card on a phone", view: card, width: 256, screen: phone(390) },
  { name: "the context card on a desktop", view: card, width: 256, screen: desktop },
  { name: "the Info tab on a 390px phone", view: info, width: 304, screen: phone(390) },
  { name: "the Info tab on a 320px phone", view: info, width: 234, screen: phone(320) },
  { name: "the Info tab on a desktop", view: info, width: 358, screen: desktop },
];

for (const { name, view, width, screen } of layouts) {
  test(`${name} shows a five-digit port beside a long command`, async () => {
    const slot = renderSlot(
      { id: "servers", component: view } as never,
      {},
      {
        pluginId: "kitchen-sink",
        sidebarThreads: {
          status: "ready",
          threads: [THREAD] as never,
          projects: [{ id: "proj_1", name: "bb-plugins" }] as never,
        },
        rpc: { threadDevServers: () => ({ servers: [SERVER] }) } as never,
      },
    );
    await slot.findByText(SERVER.command);
    const html = document.body.innerHTML;
    const isPhone = "isMobile" in screen;
    const page = isPhone ? phonePage : desktopPage;
    await page.setViewportSize(screen.viewport);
    // bb's phone text is 14px where a desktop's is 12px.
    const text = isPhone ? "<style>:root{--text-xs:14px}</style>" : "";
    await page.setContent(
      `<meta name="viewport" content="width=device-width, initial-scale=1"><style>${await cachedCss(html)}</style>${text}<main style="width:${width}px">${html}</main>`,
    );

    const port = page.getByText(/:49152$/).last();
    const seen = await port.evaluate((element) => {
      let edge = Infinity;
      for (let box = element.parentElement; box; box = box.parentElement)
        if (getComputedStyle(box).overflowX !== "visible")
          edge = Math.min(edge, box.getBoundingClientRect().right);
      const digits = document.createRange();
      digits.selectNodeContents(element);
      const { right, top, height } = digits.getBoundingClientRect();
      const stop = document.querySelector('[aria-label="Stop server on port 49152"]')!;
      return {
        cut: element.scrollWidth > element.clientWidth,
        past: Math.max(0, right - edge),
        onStop: stop.contains(document.elementFromPoint(right - 2, top + height / 2)),
        // On a desktop the card draws Stop over the command, on hover only.
        intoStop: Math.max(0, right - stop.getBoundingClientRect().left),
      };
    });
    expect(seen.cut).toBe(false);
    expect(seen.past).toBeLessThanOrEqual(0.5);
    expect(seen.onStop).toBe(false);
    expect(seen.intoStop).toBeLessThanOrEqual(0.5);
    // The command is what gives way.
    const command = page.getByText(SERVER.command, { exact: true });
    expect(await command.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  });
}

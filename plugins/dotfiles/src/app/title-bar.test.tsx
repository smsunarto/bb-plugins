/** The title bar's machine line, drawn in Chromium at a phone's width: jsdom cuts nothing. */
import { afterEach, expect, test } from "vite-plus/test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { installDom } from "@bb-plugins/testing";
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import { chromium } from "playwright-core";
import { compile } from "tailwindcss";

installDom();
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { cleanup } = await import("@testing-library/react");
const { queryClient } = await import("./query.ts");

afterEach(() => {
  cleanup();
  queryClient.clear();
});

const NAME = "scotts-very-long-macbook-pro-name.local";
const host = { id: "host_mac", name: NAME };
const ready = {
  state: "ready",
  host,
  repoPath: "/home/me/dotfiles",
  branch: "main",
  groups: [],
  gitEntries: [],
};

async function compileCss(html: string): Promise<string> {
  const path = createRequire(import.meta.url).resolve("tailwindcss/index.css");
  const loadStylesheet = async () => ({ path, base: "/", content: readFileSync(path, "utf8") });
  const classes = [...html.matchAll(/class="([^"]+)"/gu)].flatMap(([, names]) =>
    names!.split(/\s+/u),
  );
  return (await compile('@import "tailwindcss";', { loadStylesheet })).build(classes);
}

const appPanel = (await loadPluginApp(() => import("./app.tsx"))).navPanels[0]!;

async function renderHeaderHtml(last: typeof ready | undefined): Promise<string> {
  queryClient.setQueryData(["overview:last-ready", host.id], last);
  const slot = renderSlot(
    { component: appPanel.headerContent! },
    { subPath: "" } as PluginNavPanelProps,
    {
      rpc: {
        hosts: async () => ({ selectedHostId: host.id, hosts: [{ ...host, connected: false }] }),
        overview: async () => ({ state: "offline", host }),
      },
    },
  );
  await slot.findByTitle(`${NAME} · offline`);
  const html = slot.container.innerHTML;
  cleanup();
  queryClient.clear();
  return html;
}

test('"offline" stays whole beside a long machine name, whether never read or showing its last read', async () => {
  const coldHtml = await renderHeaderHtml(undefined);
  const staleHtml = await renderHeaderHtml(ready);
  expect(staleHtml).toBe(coldHtml);

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.setContent(
      `<!doctype html><style>${await compileCss(coldHtml)}</style><body style="font-family:sans-serif">${coldHtml}`,
    );
    const seen = await page.evaluate(() => {
      const line = document.querySelector<HTMLElement>("[title]")!;
      const text = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      const bar = line.parentElement!.getBoundingClientRect();
      while (text.nextNode()) {
        const at = text.currentNode.textContent!.indexOf("offline");
        if (at < 0) continue;
        range.setStart(text.currentNode, at);
        range.setEnd(text.currentNode, at + "offline".length);
        const word = range.getBoundingClientRect();
        return {
          inBar: word.left >= bar.left && word.right <= bar.right,
          lines: line.offsetHeight <= 16,
          // The capsule's curved end takes the first few pixels.
          clearOfCurve: line.getBoundingClientRect().left - bar.left >= 6,
        };
      }
      return null;
    });
    expect(seen).toEqual({ inBar: true, lines: true, clearOfCurve: true });
  } finally {
    await browser.close();
  }
}, 30_000);

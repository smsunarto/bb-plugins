// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { cleanup, waitFor } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { chromium } from "playwright";
import { compile } from "tailwindcss";
import { afterEach, expect, test } from "vitest";
import {
  deferred,
  makeCheckoutChange,
  makePullRequest,
  makeWorkspace,
} from "../../test/builders.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { ChangesTab } from "./changes-tab.tsx";
import { writeSnapshot } from "./snapshot.ts";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

/** jsdom renders the SDK slot but has no layout engine: the markup's actual utilities, to measure it in a browser. */
async function cssOf(markup: string): Promise<string> {
  const path = createRequire(import.meta.url).resolve("tailwindcss/index.css");
  const compiler = await compile('@import "tailwindcss";', {
    loadStylesheet: async () => ({
      path,
      base: dirname(path),
      content: readFileSync(path, "utf8"),
    }),
  });
  return compiler.build(
    Array.from(markup.matchAll(/class="([^"]+)"/gu), (m) => m[1]!.split(/\s+/u)).flat(),
  );
}

test("resolving the snapshot read keeps the actions and cards at the same height", async () => {
  const row = makeCheckoutChange({
    localAt: Date.now() - 600_000,
    pullRequest: makePullRequest({
      isDraft: false,
      mergeable: "conflicting",
      additions: 308705,
      deletions: 2502,
      commits: 34,
    }),
    workspace: makeWorkspace({ uncommitted: [{ path: "app/main.ts", kind: "modified" }] }),
  });
  writeSnapshot("thread", row);
  const read = deferred<Record<string, typeof row>>();
  const slot = renderSlot(
    { component: ChangesTab },
    { threadId: "thread" },
    {
      experimental_rpcContract: sourceControlContract,
      rpc: { changeForThread: () => read.promise },
    },
  );
  await slot.findByTestId("sc-uncommitted");
  expect(slot.getByTestId("sc-read-state").textContent).toMatch(/Read /);
  const snapshot = slot.container.innerHTML;
  read.resolve({ thread: row });
  await waitFor(() => expect(slot.queryByTestId("sc-read-state")).toBeNull());
  const healthy = slot.container.innerHTML;

  const css = await cssOf(snapshot + healthy);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const selectors = [
      '[data-testid="sc-open-review"]',
      'a[aria-label$="on GitHub"]',
      '[data-host-bound="pull"]',
      '[data-testid="sc-uncommitted"]',
      '[data-testid="sc-branch"]',
    ];
    async function positions(markup: string) {
      await page.setContent(
        `<!doctype html><style>${css}</style><main style="width:320px">${markup}</main>`,
      );
      return page.evaluate(
        (targets) =>
          targets.map((selector) => document.querySelector(selector)!.getBoundingClientRect().y),
        selectors,
      );
    }
    const before = await positions(snapshot);
    expect(before[4]).toBeGreaterThan(before[3]!);
    expect(await positions(healthy)).toEqual(before);
  } finally {
    await browser.close();
  }
}, 30000);

const LONG = "a-very-long-name-that-goes-on-well-past-the-width-of-a-phone-screen";
const uncommitted = { uncommitted: [], moreUncommitted: 12_345 };

test("the line under the branch name is one row at 390px, and only the name in it is cut", async () => {
  const cases = {
    "a long repository name": {
      cut: LONG,
      row: makeCheckoutChange({
        workspace: makeWorkspace({
          github: { repo: { owner: "smsunarto", name: LONG }, headOwner: "smsunarto" },
          ...uncommitted,
        }),
      }),
    },
    "a long branch with a pull request": {
      cut: LONG,
      row: makeCheckoutChange({
        branch: `scott/${LONG}`,
        pullRequest: makePullRequest({ additions: 308_705, deletions: 2_502, commits: 34 }),
      }),
    },
    "no branch name": {
      cut: "This thread has no branch of its own here",
      row: makeCheckoutChange({ branch: null, workspace: makeWorkspace(uncommitted) }),
    },
  };
  const markup: Record<string, string> = {};
  for (const [name, { row }] of Object.entries(cases)) {
    const slot = renderSlot(
      { component: ChangesTab },
      { threadId: "thread" },
      {
        experimental_rpcContract: sourceControlContract,
        rpc: { changeForThread: () => ({ thread: row }) },
      },
    );
    await slot.findByTestId("sc-local-line");
    markup[name] = slot.container.innerHTML;
    cleanup();
    localStorage.clear();
  }
  const css = await cssOf(Object.values(markup).join(""));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    for (const [name, { cut }] of Object.entries(cases)) {
      await page.setContent(`<!doctype html><style>${css}</style>${markup[name]}`);
      const measured = await page.evaluate(() => {
        const line = document.querySelector<HTMLElement>('[data-testid="sc-local-line"]')!;
        const box = line.getBoundingClientRect();
        const parts = [...line.children].map((each) => each.getBoundingClientRect());
        const clipped = [line, ...line.querySelectorAll<HTMLElement>("*")].filter(
          (each) => each.clientWidth > 0 && each.scrollWidth > each.clientWidth,
        );
        return {
          parts: parts.length,
          oneRow:
            Math.max(...parts.map((each) => each.top)) <
            Math.min(...parts.map((each) => each.bottom)),
          inside: box.right <= 390 && parts.every((each) => each.right <= box.right + 0.5),
          cut: clipped.map((each) => [
            each.textContent,
            getComputedStyle(each).textOverflow,
            each.clientWidth > 40,
          ]),
        };
      });
      expect(measured, name).toEqual({
        parts: expect.any(Number),
        oneRow: true,
        inside: true,
        cut: [[expect.stringContaining(cut), "ellipsis", true]],
      });
      expect(measured.parts, name).toBeGreaterThan(1);
    }
  } finally {
    await browser.close();
  }
}, 30000);

// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { cleanup, waitFor } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { chromium } from "playwright-core";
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

  // jsdom renders the SDK slot but has no layout engine. Measure both renders with their actual utilities.
  const path = createRequire(import.meta.url).resolve("tailwindcss/index.css");
  const compiler = await compile('@import "tailwindcss";', {
    loadStylesheet: async () => ({
      path,
      base: dirname(path),
      content: readFileSync(path, "utf8"),
    }),
  });
  const tokens = Array.from((snapshot + healthy).matchAll(/class="([^"]+)"/gu), (m) =>
    m[1]!.split(/\s+/u),
  ).flat();
  const css = compiler.build(tokens);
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

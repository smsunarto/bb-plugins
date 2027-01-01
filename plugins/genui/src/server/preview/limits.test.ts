// How many previews run at once, and what a cancelled one leaves behind. The
// browser is a stand-in: preview.test.ts drives the real one.
import { createRequire } from "node:module";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { Browser } from "playwright-core";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import plugin from "../server";

const { chromium }: typeof import("playwright-core") = createRequire(import.meta.url)(
  "playwright-core",
);

/** The plugin with a Chromium that comes up only when the test says so. */
async function setup() {
  const launches: ((browser: Browser | Error) => void)[] = [];
  const launch = vi.spyOn(chromium, "launch").mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        launches.push((browser) => (browser instanceof Error ? reject(browser) : resolve(browser)));
      }),
  );
  const { bb, harness } = createFakePluginHost({
    pluginId: "genui",
    sdk: { theme: { get: async () => ({ customCss: null }) } },
  });
  onTestFinished(async () => {
    launch.mockRestore();
    await harness.lifecycle.dispose();
  });
  await plugin(bb);
  const preview = (signal?: AbortSignal) =>
    harness.behavior.callAgentTool("preview_ui", { spec: "<p>hi</p>" }, { signal });
  return { preview, launches };
}

const says = (text: string) => ({ isError: true, content: [{ type: "text", text }] });

it("runs two previews at once and refuses a third until one finishes", async () => {
  const { preview, launches } = await setup();
  const first = preview();
  const second = preview();
  await expect.poll(() => launches.length).toBe(2);
  await expect(preview()).resolves.toMatchObject(
    says("Two previews are running. Retry after one finishes."),
  );
  launches[0]!(new Error("no display"));
  await expect(first).resolves.toMatchObject({ isError: true });
  const third = preview();
  await expect.poll(() => launches.length).toBe(3);
  launches[1]!(new Error("no display"));
  launches[2]!(new Error("Executable doesn't exist at /chromium"));
  await second;
  await expect(third).resolves.toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining("Preview needs Chromium") }],
  });
});

it("closes a browser that comes up after its preview was cancelled", async () => {
  const { preview, launches } = await setup();
  const cancel = new AbortController();
  const answer = preview(cancel.signal);
  await expect.poll(() => launches.length).toBe(1);
  cancel.abort();
  const close = vi.fn(async () => {});
  const newContext = vi.fn();
  launches[0]!({ close, newContext } as unknown as Browser);
  await expect(answer).resolves.toMatchObject(
    says("Preview cancelled or timed out. Try a smaller example."),
  );
  expect(close).toHaveBeenCalledOnce();
  expect(newContext).not.toHaveBeenCalled();
});

// @vitest-environment jsdom
// Blocks whose code hasn't all arrived. Each test starts with no chunk loaded.
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { stubPage } from "../../test/page";

const slots: ReturnType<typeof renderSlot>[] = [];
beforeEach(() => {
  vi.resetModules();
  stubPage();
});
afterEach(() => {
  for (const slot of slots.splice(0)) slot.lifecycle.unmount();
  vi.doUnmock("./components/data/charts");
  vi.unstubAllGlobals();
});

it("has code for every component it names", async () => {
  const { CHUNK_OF, loadChunk } = await import("./chunks");
  for (const [name, chunk] of Object.entries(CHUNK_OF))
    expect(typeof (await loadChunk(chunk))[name as never], name).toBe("function");
}, 60_000);

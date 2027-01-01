// @vitest-environment jsdom
// What each surface GenUI registers shows before bb has answered anything.
import { waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";
import { failedRead, mountUnanswered } from "@bb-plugins/testing/unanswered";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { loadChunk } from "./chunks";
import { loadComponents } from "../../test/chunks";

type Slot = ReturnType<typeof renderSlot>;
let app: Awaited<ReturnType<typeof loadPluginApp>>;
const slots: Slot[] = [];
beforeAll(async () => {
  app = await loadPluginApp(() => import("./app"));
  await Promise.all([loadChunk("reply"), loadComponents()]);
}, 60_000);
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(Element.prototype, "animate", {
    configurable: true,
    value: () => ({ cancel() {}, finished: Promise.resolve() }),
  });
  Object.defineProperty(Element.prototype, "scrollTo", { configurable: true, value: () => {} });
  // jsdom has no CSS object.
  vi.stubGlobal("CSS", { supports: () => false, escape: (value: string) => value });
});
afterEach(() => {
  for (const slot of slots.splice(0)) slot.lifecycle.unmount();
  vi.unstubAllGlobals();
});
async function unanswered(registration: object, props: object, options = {}) {
  const slot = await mountUnanswered(renderSlot as never, registration, props, options);
  slots.push(slot as unknown as Slot);
  return slot as unknown as Slot;
}
const STORED = { source: 'Metric("Requests", "18.2k")', language: "ui", order: 1 };
const message = { id: "msg_1", threadId: "thr_1", turnId: "turn_1", projectId: "proj_1" };

it("a reply's block claims nothing before its data arrives", async () => {
  const code =
    'Card("Work", [Changes(), Commits(), Threads(), Environments(), Table(["a"], Load("a.json")), Plugins(["genui"])])';
  const slot = await unanswered(app.codeFenceRenderers[0]!, {
    language: "ui",
    status: "closed",
    code,
    index: 0,
    message,
    Original: () => null,
  });
  expect(slot.container.querySelector(".animate-pulse")).not.toBeNull();
});

it("a ::ui line asks for its UI as its own thread, and shows an app too", async () => {
  const get_ui = vi.fn(async () => ({ ...STORED, source: "<p>Hi</p>", language: "app" }));
  const slot = await unanswered(
    app.messageDirectives[0]!,
    { attributes: { id: "storedapp1" }, source: "", message, openWorkspaceFile: null },
    { rpc: { get_ui } },
  );
  expect(get_ui).toHaveBeenCalledWith({ threadId: "thr_1", id: "storedapp1" });
  expect(slot.container.querySelector("iframe")).not.toBeNull();
});

it("a ::ui line that couldn't load shimmers again on a retry", async () => {
  const { read, retry } = failedRead();
  const slot = renderSlot(
    app.messageDirectives[0]! as never,
    { attributes: { id: "storedui05" }, source: "", message, openWorkspaceFile: null } as never,
    { rpc: { get_ui: read } } as never,
  );
  slots.push(slot);
  await waitFor(() => expect(slot.container.textContent).toContain("couldn't be loaded"));
  await retry(slot.container, "Try again");
  expect(slot.container.querySelector(".animate-pulse")).not.toBeNull();
});

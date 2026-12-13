import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { contract } from "../src/server/server.ts";

test("navigating events and typing filters reuse unchanged trace rows", async (context) => {
  const { window } = new JSDOM("", { url: "http://localhost/", pretendToBeVisual: true });
  Object.assign(globalThis, {
    // tsx may load shared UI sources outside this package with the classic JSX runtime.
    React: await import("react"),
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLFormElement: window.HTMLFormElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    DocumentFragment: window.DocumentFragment,
    CustomEvent: window.CustomEvent,
    MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle,
    requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: window.cancelAnimationFrame,
  });
  const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
  const { fireEvent } = await import("@testing-library/react");
  const { queryClient } = await import("../src/app/query.ts");
  const app = await loadPluginApp(() => import("../src/app/app.tsx"));
  const now = Date.UTC(2026, 0, 1);
  const sessions = [
    {
      id: "s1",
      title: "Fixture",
      provider: "codex",
      startedAt: now,
      updatedAt: now,
      eventCount: 3,
    },
  ];
  const events = ["one", "two", "three"].map((id, index) => ({
    id,
    title: id,
    preview: id,
    timestamp: now + index * 1000,
    kind: "message",
    template: "message",
    evidence: [],
    provenance: { line: index + 1 },
  }));
  const dates = context.mock.method(Date.prototype, "toLocaleString");
  const times = context.mock.method(Date.prototype, "toLocaleTimeString");
  const slot = renderSlot(
    app.navPanels[0]!,
    { subPath: "" },
    {
      rpc: {
        overview: () => ({ hosts: [{ id: "host", name: "Local", online: true }] }),
        status: () => ({ roots: [], revision: 0 }),
        sessions: () => ({ items: sessions, nextCursor: null }),
        events: (input) => {
          const { query = "" } = contract.events.input.parse(input);
          return { items: events.filter((event) => event.id.includes(query)), nextCursor: null };
        },
        event: (input) => ({
          sourceState: "available",
          related: [],
          body: {
            type: "text",
            format: "plain",
            text: "Detail " + contract.event.input.parse(input).eventId,
          },
        }),
      },
    },
  );
  context.after(() => {
    slot.lifecycle.unmount();
    queryClient.clear();
    window.close();
  });
  const detail = (id: string) => slot.findByText("Detail " + id, {}, { timeout: 10000 });
  await detail("one");
  const list = slot.getByLabelText("Trace events");
  const buttons = list.querySelectorAll("button");
  assert.equal(buttons.length, 3);
  assert.ok(dates.mock.callCount() > 0);
  assert.ok(times.mock.callCount() >= 3);
  dates.mock.resetCalls();
  times.mock.resetCalls();
  fireEvent.keyDown(buttons[0]!, { key: "j" });
  await detail("two");
  assert.equal(document.activeElement, buttons[1]);
  assert.equal(buttons[1]!.getAttribute("aria-pressed"), "true");
  const field = slot.getByLabelText("Search events");
  fireEvent.change(field, { target: { value: "three" } });
  assert.equal(dates.mock.callCount(), 0);
  assert.equal(times.mock.callCount(), 0);
  await detail("three");
  assert.equal(slot.getByLabelText("Trace events").querySelectorAll("button").length, 1);
  assert.ok(times.mock.callCount() > 0);
});

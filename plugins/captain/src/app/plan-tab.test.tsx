// @vitest-environment jsdom
/** A plan question in the side panel: opening it from the banner, and the tab itself. */
import { act, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { CompactViewportOverrideProvider } from "@bb-plugins/ui/hooks/use-compact-viewport";
import type { JsonValue } from "@get-bb/plugin-sdk/app";
import type { AskItem, QueueItem } from "../contract/queue.ts";
import { planAskId } from "./plan-tab-id.ts";
import * as A from "../../test/app-fixtures.ts";

const U = A.ui;
const { app, banner } = await A.loadCaptainSlots();
const planTab = app.tabs.find(({ id }) => id === "plan")!;
afterEach(() => (A.cleanupBannerTest(), vi.restoreAllMocks()));

const PLAN = A.makeAsk({
  id: "a3",
  askKind: "plan",
  text: "Approve the plan: reorder tasks",
  detail: "Tasks keep the order you drag them into.",
  options: ["Approve", "Request changes", "Hold"],
  task: "BBP-147",
});

function renderTab(
  params: unknown,
  o: {
    compact?: boolean;
    asks?: () => QueueItem[];
    rpc?: Record<string, (...args: never[]) => unknown>;
  } = {},
) {
  const slot = A.renderCaptainSlot(planTab, { threadId: A.CAPTAIN, environment: null, params }, {
    pluginId: "captain",
    rpc: A.buildBannerRpc({ asks: o.asks ?? [PLAN], rpc: o.rpc }) as never,
    ...(o.compact && {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <CompactViewportOverrideProvider isCompactViewport>
          {children}
        </CompactViewportOverrideProvider>
      ),
    }),
  } as never);
  return slot;
}

test("the tab shows the plan its opener named, and leaves the answers to the banner beside it", async () => {
  const other: AskItem = { ...PLAN, id: "a9", key: "ask:a9", detail: "Another plan." };
  const slot = renderTab({ askId: "a3" }, { asks: () => [other, PLAN] });
  await slot.findByText("Tasks keep the order you drag them into.");
  slot.getByRole("heading", { name: PLAN.text });
  U.hasText(slot.container, "BBP-147");
  U.noText(slot.container, "Another plan.");
  U.noBtns(slot, "Approve", "Hold", /^Dismiss/u);
});

test("where the tab covers the thread, as on a phone, it takes the answer itself", async () => {
  const restore = A.mockMatchMedia(true);
  const slot = renderTab({ askId: "a3" }, { compact: true });
  await U.clickFound(slot, "Approve");
  await U.expectRpc(slot, "resolveAsk", [{ askId: "a3", answer: "Approve" }]);
  restore();
});

test("on a phone the tab dismisses the plan beside its title, and a refusal brings that back", async () => {
  const restore = A.mockMatchMedia(true);
  const reply = A.deferred<never>();
  const slot = renderTab({ askId: "a3" }, { compact: true, rpc: { dismiss: () => reply.promise } });
  const button = await U.findBtn(slot, "Dismiss BBP-147");
  U.follows(button, U.btn(slot, "Approve"));
  act(() => button.focus());
  act(() => button.click());
  await U.expectRpc(slot, "dismiss", [{ captainId: A.CAPTAIN, key: PLAN.key }]);
  // It leaves at once, with its answers; the text stays for whoever is reading it.
  U.noBtns(slot, /^Dismiss/u, "Approve");
  slot.getByText(PLAN.detail!);
  slot.getByText("Dismissed");
  expect(slot.container.contains(document.activeElement)).toBe(true);
  reply.reject(new Error("a3 was already answered"));
  await U.findBtn(slot, "Dismiss BBP-147");
  U.noText(slot.container, "Dismissed", "Answered");
  U.hasText(slot.container, `Couldn't dismiss ${PLAN.text}: a3 was already answered`);
  expect(U.inputsOf(slot, "resolveAsk")).toEqual([]);
  restore();
});

test("a dismissed plan says so, sent and settled, and never that it was answered", async () => {
  const restore = A.mockMatchMedia(true);
  const server: { asks: QueueItem[] } = { asks: [PLAN] };
  const slot = renderTab(
    { askId: "a3" },
    {
      compact: true,
      asks: () => server.asks,
      rpc: { dismiss: () => ((server.asks = []), { dismissedAt: Date.now() }) },
    },
  );
  await U.clickFound(slot, "Dismiss BBP-147");
  slot.getByText("Dismissed");
  await U.expectRpc(slot, "dismiss", [{ captainId: A.CAPTAIN, key: PLAN.key }]);
  await act(() => slot.experimental_invalidateRpc(null));
  await act(() => U.settle());
  slot.getByText("Dismissed");
  slot.getByText(PLAN.detail!);
  U.noText(slot.container, "Answered", "No longer waiting");
  restore();
});

test("dismissed from the banner beside it, the plan's tab says so too", async () => {
  const server: { asks: QueueItem[] } = { asks: [PLAN] };
  const asks = () => server.asks;
  A.renderCaptainBanner(banner, {
    asks,
    rpc: { dismiss: () => ((server.asks = []), { dismissedAt: Date.now() }) },
  });
  const tab = renderTab({ askId: "a3" }, { asks });
  await tab.findByText(PLAN.detail!);
  await waitFor(() => U.row(PLAN.key));
  U.dismiss(PLAN.key);
  await tab.findByText("Dismissed");
});

test("the tab shows its own plan's refusal, and no other item's", async () => {
  const restore = A.mockMatchMedia(true);
  const other = A.makeAsk({ id: "a9", key: "ask:a9", text: "Pick a cache", task: "BBP-9" });
  const refused = ({ key }: { key: string }) => Promise.reject(new Error(`${key} is held`));
  const both = { asks: () => [PLAN, other], rpc: { dismiss: refused } };
  A.renderCaptainBanner(banner, both);
  const tab = renderTab({ askId: "a3" }, { compact: true, ...both });
  await waitFor(() => U.btn(tab.container, "Dismiss BBP-147"));
  await waitFor(() => U.row(other.key));
  U.dismiss(other.key);
  await waitFor(() => U.hasText(document.body, "ask:a9 is held"));
  U.noText(tab.container, "ask:a9 is held");
  U.clickBtn(tab.container, "Dismiss BBP-147");
  await waitFor(() => U.hasText(tab.container, "ask:a3 is held"));
  U.noText(tab.container, "ask:a9 is held");
  restore();
});

test("an answer on its way says Sending, then Answered once it left the queue", async () => {
  const server: { asks: QueueItem[] } = { asks: [{ ...PLAN, answer: "Approve" }] };
  const slot = renderTab({ askId: "a3" }, { asks: () => server.asks });
  await slot.findByText(/Sending/u);
  server.asks = [];
  await act(() => slot.experimental_invalidateRpc(null));
  await slot.findByText("Answered");
});

test("a plan closed somewhere else stays readable, and claims no answer", async () => {
  const server: { asks: QueueItem[] } = { asks: [PLAN] };
  const slot = renderTab({ askId: "a3" }, { asks: () => server.asks });
  await slot.findByText("Tasks keep the order you drag them into.");
  server.asks = [];
  await act(() => slot.experimental_invalidateRpc(null));
  await slot.findByText("No longer waiting");
  slot.getByText("Tasks keep the order you drag them into.");
});

test("a tab reopened after its plan was answered says the plan no longer waits", async () => {
  const slot = renderTab({ askId: "a3" }, { asks: () => [] });
  await slot.findByText("This plan no longer waits for you.");
});

test("params saved by another version name no plan", () => {
  const others: JsonValue[] = [null, "a3", ["a3"], { askId: 3 }, {}];
  expect(others.filter((each) => planAskId(each) !== null)).toEqual([]);
  expect(planAskId({ askId: "a3" })).toBe("a3");
});

const SHOWING = {
  open: true,
  selectedKey: "tab-1",
  tabs: [
    {
      key: "tab-1",
      title: "Plan",
      status: null,
      closable: true,
      detail: {
        kind: "plugin",
        pluginId: "captain",
        tab: { id: "plan", context: { kind: "thread" } },
        params: { askId: "a3" },
      },
    },
  ],
};

test("Read plan opens the tab; while it shows, the banner drops its copy and offers Close plan", async () => {
  const { slot } = A.renderCaptainBanner(banner, { asks: [PLAN], pluginId: "captain" });
  await U.clickFound(slot, "Read plan");
  expect(slot.inspection.experimental_panelCalls).toEqual([
    {
      method: "openTab",
      options: expect.objectContaining({ params: { askId: "a3" }, title: "Plan" }),
    },
  ]);
  A.cleanupBannerTest();

  const beside = A.renderCaptainBanner(banner, {
    asks: [PLAN],
    pluginId: "captain",
    panelTabs: SHOWING,
  }).slot;
  await U.findBtn(beside, "Close plan");
  U.noText(beside.container, PLAN.detail);
  // The answers stay in the banner, beside the text.
  U.btn(beside, "Approve");
});

test("with no side panel to open, Read plan shows the whole text in the banner", async () => {
  const { slot } = A.renderCaptainBanner(banner, { asks: [PLAN], sidePanel: false });
  await U.clickFound(slot, "Read plan");
  await waitFor(() =>
    expect(U.expanded(slot.container.querySelector("[data-captain-more]")!)).toBe("true"),
  );
});

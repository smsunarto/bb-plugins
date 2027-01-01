import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { PluginBrowserBbSdk } from "@get-bb/plugin-sdk/app";
import type { CloudSessionView } from "../shared/devin.ts";

installDom();
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { act, cleanup, fireEvent, waitFor } = await import("@testing-library/react");
const { queryClient } = await import("./query.ts");
beforeEach(() => queryClient.clear());
afterEach(cleanup);

type ThreadChange = Parameters<
  Extract<Parameters<PluginBrowserBbSdk["subscribe"]>[0], { event: "thread:changed" }>["callback"]
>[0];

const ACTIVE: CloudSessionView = {
  state: "active",
  sessionId: "devin-118de5960fdb40e0a6f497b55554e7ce",
  url: "https://app.devin.ai/sessions/118de5960fdb40e0a6f497b55554e7ce",
  attachCommand: "devin --cloud -r devin-118de5960fdb40e0a6f497b55554e7ce",
};

async function renderBanner(initial: CloudSessionView) {
  const app = await loadPluginApp(() => import("./app.tsx"));
  const registration = app.composerCustomizations.find((c) => c.id === "cloud-session")
    ?.banners?.[0];
  if (!registration) throw new Error("Missing Cloud banner");
  let view: CloudSessionView | Promise<CloudSessionView> = initial;
  const listeners = new Set<(event: ThreadChange) => void>();
  const slot = renderSlot(
    registration,
    {},
    {
      pluginId: "devin",
      composer: {
        scope: {
          kind: "thread",
          threadId: "thr_cloud",
          projectId: "prj_cloud",
          environmentId: null,
        },
      },
      rpc: { cloudSession: () => view },
      sdk: {
        subscribe: (args) => {
          if (args.event !== "thread:changed") throw new Error("Unexpected subscription");
          const callback = args.callback as (event: ThreadChange) => void;
          listeners.add(callback);
          return () => {
            listeners.delete(callback);
          };
        },
      },
    },
  );
  const calls = () => slot.inspection.rpcCalls.filter((c) => c.method === "cloudSession").length;
  const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  await settle();
  return {
    slot,
    calls,
    settle,
    listeners,
    setView: (next: CloudSessionView | Promise<CloudSessionView>) => {
      view = next;
    },
    change: async (id: string, changes: ThreadChange["changes"], eventTypes?: string[]) => {
      await act(async () => {
        for (const listener of listeners)
          listener({
            type: "changed",
            entity: "thread",
            id,
            changes,
            ...(eventTypes === undefined ? {} : { metadata: { eventTypes: eventTypes as never } }),
          });
      });
      await settle();
    },
  };
}

test("the banner skips other providers and follows the thread even during a picker handoff", async () => {
  const app = await loadPluginApp(() => import("./app.tsx"));
  const banner = app.composerCustomizations.find((c) => c.id === "cloud-session")?.banners?.[0];
  if (!banner) throw new Error("Missing Cloud banner");
  const scope = (threadId: string) => ({
    kind: "thread" as const,
    threadId,
    projectId: "prj_cloud",
    environmentId: null,
  });
  const ready = (id: string, providerId: string) => ({
    status: "ready" as const,
    thread: { ...makeThreadResponse({ id, providerId }), workEnvironmentIds: [] },
  });
  let subscriptions = 0;
  const slot = renderSlot(
    banner,
    {},
    {
      pluginId: "devin",
      composer: { scope: scope("thr_other"), selection: { providerId: "codex" } },
      threads: { thr_other: ready("thr_other", "codex"), thr_cloud: ready("thr_cloud", "devin") },
      rpc: { cloudSession: () => ACTIVE },
      sdk: {
        subscribe(args) {
          if (args.event === "thread:changed") subscriptions++;
          return () => {};
        },
      },
    },
  );
  expect(slot.inspection.rpcCalls).toHaveLength(0);
  expect(subscriptions).toBe(0);
  await act(() => slot.behavior.setComposerScope(scope("thr_cloud")));
  expect(await slot.findByText("Active")).toBeTruthy();
  expect(subscriptions).toBe(1);
  await act(() => slot.behavior.setComposerScope(scope("thr_other")));
  expect(slot.container.textContent).toBe("");
  expect(slot.inspection.rpcCalls).toHaveLength(1);
});

test("an identity event heard while a read is out gets one more read", async () => {
  const banner = await renderBanner({ state: "starting" });
  let release!: () => void;
  banner.setView(
    new Promise<CloudSessionView>((resolve) => {
      release = () => resolve({ state: "starting" });
    }),
  );
  // The turn ends, and its read is still out when the bridge names the session.
  await banner.change("thr_cloud", ["status-changed"]);
  banner.setView(ACTIVE);
  await banner.change("thr_cloud", ["events-appended"], ["thread/identity"]);
  expect(banner.calls()).toBe(2);
  await act(async () => release());
  await banner.settle();
  expect(banner.calls()).toBe(3);
  expect(banner.slot.getByText("Active")).toBeTruthy();
});

async function cloudToggleBanner() {
  const app = await loadPluginApp(() => import("./app.tsx"));
  const customization = app.composerCustomizations.find((c) => c.id === "cloud-toggle");
  // A hidden action would still hold one of bb's three inline action slots.
  expect(customization?.actions).toBeUndefined();
  const banner = customization?.banners?.[0];
  if (!banner) throw new Error("Missing Cloud toggle");
  return banner;
}

const TOGGLE_RPC = {
  // BB 0.52.1 has the status RPC but no external-session provider.
  cloudStatus: () => ({
    supported: false,
    configured: false,
    online: false,
    partial: false,
    lastSync: 0,
    projectId: null,
    issue: "Update BB to enable native Devin Cloud sync.",
    notices: [],
    serverTime: 1,
  }),
  cloudIntent: () => ({ armed: false, expiresInMs: null }),
  setCloudIntent: (input: unknown) => {
    const { armed } = input as { armed: boolean };
    return { armed, expiresInMs: armed ? 10 * 60_000 : null };
  },
};

test("pressing Cloud arms the thread for a Devin Cloud VM", async () => {
  const toggle = await cloudToggleBanner();
  const sent: unknown[] = [];
  const slot = renderSlot(
    toggle,
    {},
    {
      pluginId: "devin",
      composer: {
        scope: { kind: "new-thread", projectId: "prj_1" },
        selection: { providerId: "devin", model: "swe-1.6" },
      },
      rpc: {
        ...TOGGLE_RPC,
        setCloudIntent: (input: unknown) => {
          sent.push(input);
          return TOGGLE_RPC.setCloudIntent(input);
        },
      },
    },
  );
  const button = await slot.findByRole("button", { name: "Cloud" });
  expect(button.getAttribute("aria-pressed")).toBe("false");
  await act(async () => fireEvent.click(button));
  expect(button.getAttribute("aria-pressed")).toBe("true");
  expect(sent).toEqual([{ armed: true }]);
  // The intent is server-wide and expires, so the row says so in words.
  await waitFor(() =>
    expect(slot.getByText("Next new Devin thread runs in Cloud · 10 min left")).toBeTruthy(),
  );
  expect(slot.getByRole("status").textContent).toBe("Devin Cloud on for the next new Devin thread");
  await act(async () => fireEvent.click(button));
  expect(slot.queryByText(/Next new Devin thread runs in Cloud/)).toBeNull();
  slot.unmount();
});

test("copying the attach command goes through bb's clipboard writer", async () => {
  const banner = await renderBanner(ACTIVE);
  await act(async () => fireEvent.click(banner.slot.getByLabelText("Copy Devin attach command")));
  expect(banner.slot.inspection.experimental_clipboardWrites).toEqual([
    { text: ACTIVE.attachCommand },
  ]);
  expect(banner.slot.getByText("Copied")).toBeTruthy();
});

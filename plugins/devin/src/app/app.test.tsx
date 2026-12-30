import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import { failedRead, mountUnanswered } from "@bb-plugins/testing/unanswered";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { PluginBrowserBbSdk } from "@get-bb/plugin-sdk/app";
import type { CloudSessionView } from "../shared/devin.ts";

installDom();
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { useComposer } = await import("@get-bb/plugin-sdk/app");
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

test("a starting banner turns active when the thread's identity event arrives, with no timer", async () => {
  const banner = await renderBanner({ state: "starting" });
  expect(banner.slot.getByText("Starting")).toBeTruthy();
  expect(banner.calls()).toBe(1);

  // Streaming deltas and other threads cannot carry the session id.
  await banner.change("thr_cloud", ["events-appended"], ["item/agentMessage/delta"]);
  await banner.change("thr_other", ["events-appended", "status-changed"]);
  await banner.settle();
  expect(banner.calls()).toBe(1);

  banner.setView(ACTIVE);
  await banner.change("thr_cloud", ["events-appended"], ["thread/identity"]);
  expect(banner.calls()).toBe(2);
  expect(banner.slot.getByText("Active")).toBeTruthy();
  expect(banner.slot.getByText("Open in Devin")).toBeTruthy();
  // Active is final: nothing listens any more.
  expect(banner.listeners.size).toBe(0);
});

test("a thread that never runs on Cloud renders nothing and stops listening", async () => {
  const banner = await renderBanner({ state: "hidden" });
  expect(banner.slot.container.textContent).toBe("");
  expect(banner.listeners.size).toBe(0);
  expect(banner.calls()).toBe(1);
});

test("an unclaimed Devin thread shows its Cloud banner once its first turn starts", async () => {
  const banner = await renderBanner({ state: "unclaimed" });
  expect(banner.slot.container.textContent).toBe("");
  expect(banner.listeners.size).toBe(1);

  banner.setView({ state: "starting" });
  await banner.change("thr_cloud", ["status-changed"]);
  expect(banner.calls()).toBe(2);
  expect(banner.slot.getByText("Starting")).toBeTruthy();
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

test("a starting banner reconciles once realtime reconnects", async () => {
  const banner = await renderBanner({ state: "starting" });
  await act(() => banner.slot.behavior.setRealtimeConnectionState("reconnecting"));
  banner.setView(ACTIVE);
  await act(() => banner.slot.behavior.setRealtimeConnectionState("connected"));
  await banner.settle();
  expect(banner.calls()).toBe(2);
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

test("the Cloud toggle shows only while the composer's selected provider is Devin", async () => {
  const toggle = await cloudToggleBanner();
  const cases = [
    { selection: { providerId: "devin", model: "swe-1.6" }, visible: true },
    { selection: { providerId: "claude-code" }, visible: false },
    // No pickers resolved yet: nothing says Devin is selected.
    { selection: undefined, visible: false },
  ];
  for (const { selection, visible } of cases) {
    const slot = renderSlot(
      toggle,
      {},
      {
        pluginId: "devin",
        composer: {
          scope: { kind: "new-thread", projectId: "prj_1" },
          ...(selection === undefined ? {} : { selection }),
        },
        rpc: TOGGLE_RPC,
      },
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(slot.queryByRole("button", { name: /Cloud/ }) !== null).toBe(visible);
    slot.unmount();
  }
});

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
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  const button = slot.getByRole("button", { name: "Cloud" });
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

test("an armed intent read from the server shows its time left", async () => {
  const toggle = await cloudToggleBanner();
  const slot = renderSlot(
    toggle,
    {},
    {
      pluginId: "devin",
      composer: {
        scope: { kind: "new-thread", projectId: "prj_1" },
        selection: { providerId: "devin", model: "swe-1.6" },
      },
      rpc: { ...TOGGLE_RPC, cloudIntent: () => ({ armed: true, expiresInMs: 4 * 60_000 + 1 }) },
    },
  );
  await waitFor(() =>
    expect(slot.getByText("Next new Devin thread runs in Cloud · 5 min left")).toBeTruthy(),
  );
  expect(slot.getByRole("button", { name: "Cloud" }).getAttribute("aria-pressed")).toBe("true");
  slot.unmount();
});

test("a failed arm reverts the toggle and says the thread will run locally", async () => {
  const toggle = await cloudToggleBanner();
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
        setCloudIntent: () => {
          throw new Error("offline");
        },
      },
    },
  );
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  const button = slot.getByRole("button", { name: "Cloud" });
  await act(async () => fireEvent.click(button));
  await waitFor(() =>
    expect(slot.getByRole("alert").textContent).toBe(
      "Couldn't turn on Devin Cloud. The next thread will run locally.",
    ),
  );
  expect(button.getAttribute("aria-pressed")).toBe("false");
  slot.unmount();
});

test("the Cloud toggle follows the provider picker as the user switches", async () => {
  const toggle = await cloudToggleBanner();
  const Toggle = toggle.component;
  let answers: () => unknown = () => ({ armed: false, expiresInMs: null });
  function PickerAndToggle() {
    const composer = useComposer();
    return (
      <>
        <button onClick={() => void composer.setSelection({ providerId: "devin" })} type="button">
          Pick Devin
        </button>
        <button onClick={() => void composer.setSelection({ providerId: "codex" })} type="button">
          Pick Codex
        </button>
        <Toggle />
      </>
    );
  }
  const slot = renderSlot(
    { component: PickerAndToggle },
    {},
    {
      pluginId: "devin",
      composer: {
        scope: { kind: "new-thread", projectId: "prj_1" },
        selection: { providerId: "codex" },
      },
      rpc: { ...TOGGLE_RPC, cloudIntent: () => answers() },
    },
  );
  expect(slot.queryByRole("button", { name: "Cloud" })).toBeNull();
  await act(async () => fireEvent.click(slot.getByText("Pick Devin")));
  expect(await slot.findByRole("button", { name: "Cloud" })).toBeTruthy();
  await act(async () => fireEvent.click(slot.getByRole("button", { name: "Cloud" })));
  await act(async () => fireEvent.click(slot.getByText("Pick Codex")));
  expect(slot.queryByRole("button", { name: "Cloud" })).toBeNull();

  // The press outdated the last read, so coming back waits for a new one.
  answers = () => new Promise(() => {});
  await act(async () => fireEvent.click(slot.getByText("Pick Devin")));
  expect(slot.container.querySelector("[data-devin-cloud-unknown]")).not.toBeNull();
});

test("copying the attach command goes through bb's clipboard writer", async () => {
  const banner = await renderBanner(ACTIVE);
  await act(async () => fireEvent.click(banner.slot.getByLabelText("Copy Devin attach command")));
  expect(banner.slot.inspection.experimental_clipboardWrites).toEqual([
    { text: ACTIVE.attachCommand },
  ]);
  expect(banner.slot.getByText("Copied")).toBeTruthy();
});

test("a submit from the thread composer re-reads a live Cloud session", async () => {
  const app = await loadPluginApp(() => import("./app.tsx"));
  const banner = app.composerCustomizations.find((c) => c.id === "cloud-session")?.banners?.[0];
  if (!banner) throw new Error("Missing Cloud banner");
  const Banner = banner.component;
  function BannerAndEnter() {
    const composer = useComposer();
    return (
      <>
        <Banner />
        <button onClick={() => void composer.submit()} type="button">
          Enter
        </button>
      </>
    );
  }
  const slot = renderSlot(
    { component: BannerAndEnter },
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
        text: "go",
      },
      rpc: { cloudSession: () => ({ state: "unclaimed" }) },
      sdk: { subscribe: () => () => {} },
    },
  );
  const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  await settle();
  const reads = () => slot.inspection.rpcCalls.filter((c) => c.method === "cloudSession").length;
  expect(reads()).toBe(1);
  await act(async () => fireEvent.click(slot.getByText("Enter")));
  await settle();
  expect(slot.inspection.composer.submits).toHaveLength(1);
  expect(reads()).toBe(2);
});

const NEW_DEVIN_THREAD = {
  scope: { kind: "new-thread" as const, projectId: "prj_1" },
  selection: { providerId: "devin", model: "swe-1.6" },
};

test("the Cloud switch shows no state, and takes no press, before the server says whether it is on", async () => {
  const slot = await mountUnanswered(
    renderSlot,
    await cloudToggleBanner(),
    {},
    {
      pluginId: "devin",
      composer: NEW_DEVIN_THREAD,
    },
  );
  const place = slot.container.querySelector("[data-devin-cloud-unknown]")!;
  expect(place.getAttribute("aria-busy")).toBe("true");
  const pill = place.querySelector("button")!;
  expect(pill.disabled).toBe(true);
  // Blank and hidden from readers: it only holds the real pill's outline and size.
  expect(pill.className).toContain("text-transparent");
  // The row sits in the composer's prompt stack, which shows no shimmer.
  expect(slot.container.querySelector(".animate-pulse")).toBeNull();
});

test("a failed first read says the switch is unknown, with Retry, instead of off", async () => {
  let reachable = false;
  const slot = renderSlot(
    await cloudToggleBanner(),
    {},
    {
      pluginId: "devin",
      composer: NEW_DEVIN_THREAD,
      rpc: {
        ...TOGGLE_RPC,
        cloudIntent: () => {
          if (!reachable) throw new Error("offline");
          return { armed: true, expiresInMs: 60_000 };
        },
      },
    },
  );
  await slot.findByRole("alert", {}, { timeout: 4_000 });
  reachable = true;
  fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  const button = await slot.findByRole("button", { name: "Cloud" });
  expect(button.getAttribute("aria-pressed")).toBe("true");
});

test("coming back after a press waits for the new answer instead of showing the old one", async () => {
  const toggle = await cloudToggleBanner();
  let intent: () => unknown = () => ({ armed: false, expiresInMs: null });
  const mount = () =>
    renderSlot(
      toggle,
      {},
      {
        pluginId: "devin",
        composer: NEW_DEVIN_THREAD,
        rpc: { ...TOGGLE_RPC, cloudIntent: () => intent() },
      },
    );
  const first = mount();
  const cloud = await first.findByRole("button", { name: "Cloud" });
  await act(async () => fireEvent.click(cloud));
  first.unmount();

  let answer!: (value: unknown) => void;
  intent = () =>
    new Promise((resolve) => {
      answer = resolve;
    });
  const back = mount();
  await waitFor(() => expect(typeof answer).toBe("function"));
  expect(back.queryByRole("button", { name: "Cloud" })).toBeNull();
  expect(back.container.querySelector("[data-devin-cloud-unknown]")).not.toBeNull();
  await act(async () => answer({ armed: true, expiresInMs: 60_000 }));
  const button = await back.findByRole("button", { name: "Cloud" });
  expect(button.getAttribute("aria-pressed")).toBe("true");
});

test.each([
  ["a first read", false],
  // The press leaves the outdated answer in the cache for the row's next visit.
  ["a read after a press", true],
])(
  "Retry on the unknown switch takes the error of %s down while it asks again",
  async (_, press) => {
    const toggle = await cloudToggleBanner();
    const mount = (cloudIntent: () => unknown) =>
      renderSlot(
        toggle,
        {},
        { pluginId: "devin", composer: NEW_DEVIN_THREAD, rpc: { ...TOGGLE_RPC, cloudIntent } },
      );
    if (press) {
      const first = mount(() => ({ armed: false, expiresInMs: null }));
      const cloud = await first.findByRole("button", { name: "Cloud" });
      await act(async () => fireEvent.click(cloud));
      first.unmount();
    }
    const { read, retry } = failedRead();
    const slot = mount(read);
    await slot.findByRole("button", { name: "Retry" }, { timeout: 4_000 });
    await act(() => retry(slot.container));
    expect(
      slot.container.querySelector('[data-devin-cloud-unknown][aria-busy="true"]'),
    ).not.toBeNull();
  },
);

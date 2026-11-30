// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { noteExpiresAt, type NoteItem, type QueueItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import { directActions, openLink } from "./banner-actions.tsx";

const app = await loadPluginApp(() => import("./app.tsx"));
const banner = app.composerCustomizations.find((each) => each.id === "needs-you")!.banners![0]!;

Element.prototype.scrollIntoView ??= () => undefined;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
  document.body.querySelectorAll("[data-test-form]").forEach((node) => node.remove());
});

const CAPTAIN = "thr_captain";
const NOW = Date.now();
const SESSION = "0f8e1c2d-3b4a-4c5d-8e6f-7a8b9c0d1e2f";

const signIn: QueueItem = {
  kind: "ask",
  key: "ask:a7",
  id: "a7",
  askKind: "access",
  text: "Sign in to Linear for the issue sync",
  detail: "1. Click **Sign in to Linear**.\n2. Sign in.\n3. Click **Done**.",
  options: ["Done", "Can't now"],
  task: null,
  since: NOW - 60_000,
  answer: null,
  link: { url: "https://linear.app/login", label: "Sign in to Linear", bbBrowser: false },
  snoozedUntil: null,
  skipOrder: null,
};
const { link: _link, ...plainAccess } = signIn;

function blockerNote(extra: Partial<NoteItem> = {}): NoteItem {
  const since = NOW - 60_000;
  return {
    kind: "note",
    key: "note:n4",
    id: "n4",
    noteKind: "blocker",
    text: "Sign in to expo.dev on Dev Mac",
    detail: "1. Open it.\n2. Sign in.",
    task: null,
    since,
    messageSeq: null,
    captainProjectId: "proj_cap",
    seenAt: null,
    expiresAt: noteExpiresAt("blocker", since, null),
    snoozedUntil: null,
    skipOrder: null,
    ...extra,
  };
}

const secretRow = (threadId: string, role: string | null): QueueItem => ({
  kind: "blocked",
  key: `blocked:pint_${threadId}`,
  threadId,
  title: "Add secrets",
  interactionKind: "plugin",
  secret: { names: ["LINEAR_API_KEY", "LINEAR_TEAM"], purpose: "Linear API access for the sync" },
  task: role === "Captain" ? null : "PLUG-19",
  role,
  since: NOW - 30_000,
  snoozedUntil: null,
  skipOrder: null,
});

function render(
  items: { asks?: QueueItem[]; notes?: NoteItem[]; crew?: QueueItem[] },
  options: { sdk?: unknown; openUrl?: (url: string) => boolean } = {},
) {
  const calls: { method: string; input: unknown }[] = [];
  const log =
    <T,>(method: string, result: (input: never) => T) =>
    (input: never) => {
      calls.push({ method, input });
      return result(input);
    };
  const tasks = {
    tasks: [],
    total: 0,
    truncated: false,
    crewError: null,
    unavailable: [],
    owners: "ready" as const,
  };
  const slot = renderSlot(banner as never, {} as never, {
    experimental_rpcContract: captainContract,
    composer: { scope: { kind: "thread", threadId: CAPTAIN } },
    experimental_panel: { openTab: () => true },
    rpc: {
      captains: log("captains", () => ({ ids: [CAPTAIN] })),
      asks: log("asks", () => ({ items: items.asks ?? [] })),
      crew: log("crew", () => ({ items: items.crew ?? [] })),
      notes: log("notes", () => ({ items: items.notes ?? [] })),
      activeTasks: log("activeTasks", () => tasks),
      resolveAsk: log("resolveAsk", () => ({ state: "answered", warnings: [] })),
      defer: log("defer", () => ({ snoozedUntil: null, skipOrder: null })),
      seeNote: log("seeNote", () => ({ seenAt: NOW })),
      dismissNote: log("dismissNote", () => ({ dismissedAt: NOW })),
    } as never,
    ...(options.sdk === undefined ? {} : { sdk: options.sdk as never }),
    ...(options.openUrl === undefined ? {} : { openUrl: options.openUrl }),
  });
  return {
    slot,
    of: (method: string) => calls.filter((c) => c.method === method).map((c) => c.input),
  };
}

const buttonNames = (root: HTMLElement) =>
  [...root.querySelectorAll("[data-captain-answer-row] button")].map(
    (button) => button.getAttribute("aria-label") ?? button.textContent,
  );

test("an access ask's link is its primary button, showing the host it opens", async () => {
  const { slot } = render({ asks: [signIn] });
  const card = await slot.findByTestId("captain-needs-you");
  const link = slot.getByRole("button", { name: "Sign in to Linear linear.app" });
  expect(buttonNames(card)).toEqual([
    "Sign in to Linearlinear.app",
    "DoneRecommended",
    "Can't now",
    "Remind me later",
    "Other…",
  ]);
  expect(link.className).toContain("bg-(--foreground)");
  expect(link.getAttribute("aria-keyshortcuts")).toBe("O");
  expect(link.getAttribute("aria-description")).toBe("Opens linear.app");
  const done = slot.getByRole("button", { name: "Done Recommended" });
  // The recommended answer keeps its star and number, but is no longer the filled button.
  expect(done.className).not.toContain("bg-(--foreground)");
  expect(done.getAttribute("aria-keyshortcuts")).toBe("1");
  expect(slot.getByRole("button", { name: "Can't now" }).getAttribute("aria-keyshortcuts")).toBe(
    "2",
  );
});

test("clicking the link opens it in the default browser with no opener, and answers nothing", async () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const { slot, of } = render({ asks: [signIn] });
  await slot.findByTestId("captain-needs-you");
  act(() => (slot.getByRole("button", { name: /Sign in to Linear/u }) as HTMLElement).click());
  expect(open).toHaveBeenCalledWith("https://linear.app/login", "_blank", "noopener,noreferrer");
  expect(slot.inspection.navigateCalls).toEqual([]);
  expect(of("resolveAsk")).toEqual([]);
});

test("a bb-browser link goes to bb's openUrl, and falls back to the default browser when bb declines", async () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const bb = { ...signIn, link: { ...signIn.link!, bbBrowser: true } };
  const first = render({ asks: [bb] }, { openUrl: () => true });
  await first.slot.findByTestId("captain-needs-you");
  act(() =>
    (first.slot.getByRole("button", { name: /Sign in to Linear/u }) as HTMLElement).click(),
  );
  expect(first.slot.inspection.navigateCalls).toEqual([
    { method: "openUrl", url: "https://linear.app/login" },
  ]);
  expect(open).not.toHaveBeenCalled();
  cleanup();
  const declined = render({ asks: [bb] }, { openUrl: () => false });
  await declined.slot.findByTestId("captain-needs-you");
  act(() =>
    (declined.slot.getByRole("button", { name: /Sign in to Linear/u }) as HTMLElement).click(),
  );
  expect(open).toHaveBeenCalledWith("https://linear.app/login", "_blank", "noopener,noreferrer");
});

test("O and Enter open the link; numbers still answer the options", async () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const { slot, of } = render({ asks: [signIn] });
  const card = await slot.findByTestId("captain-needs-you");
  act(() => card.focus());
  fireEvent.keyDown(card, { key: "o" });
  fireEvent.keyDown(card, { key: "Enter" });
  expect(open).toHaveBeenCalledTimes(2);
  expect(of("resolveAsk")).toEqual([]);
  fireEvent.keyDown(card, { key: "1" });
  await waitFor(() => expect(of("resolveAsk")).toEqual([{ askId: "a7", answer: "Done" }]));
});

test("a link that is not https or loopback http gives no button and never opens", () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const navigate = { openUrl: vi.fn(() => true) } as never;
  for (const url of ["javascript:alert(1)", "http://evil.example/", "https://u:p@linear.app/"]) {
    const bad = { ...signIn, link: { ...signIn.link!, url } } as QueueItem;
    expect(directActions(bad, { navigate, sdk: {} as never })).toEqual([]);
    openLink({ url, label: "x", bbBrowser: true }, navigate);
  }
  expect(open).not.toHaveBeenCalled();
});

test("an access ask without a link keeps its first option as the primary button", async () => {
  const { slot } = render({ asks: [plainAccess as QueueItem] });
  const card = await slot.findByTestId("captain-needs-you");
  expect(buttonNames(card)).toEqual(["DoneRecommended", "Can't now", "Remind me later", "Other…"]);
  expect(slot.getByRole("button", { name: "Done Recommended" }).className).toContain(
    "bg-(--foreground)",
  );
});

test("a blocker note's link comes before Dismiss", async () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const note = blockerNote({
    link: { url: "https://expo.dev/login", label: "Sign in to Expo", bbBrowser: false },
  });
  const { slot } = render({ notes: [note] });
  const card = await slot.findByTestId("captain-needs-you");
  expect(buttonNames(card).slice(0, 2)).toEqual(["Sign in to Expoexpo.dev", "Dismiss"]);
  act(() => (slot.getByRole("button", { name: /Sign in to Expo/u }) as HTMLElement).click());
  expect(open).toHaveBeenCalledWith("https://expo.dev/login", "_blank", "noopener,noreferrer");
});

test("a crew's secret request names the variables and purpose, and opens the thread beside", async () => {
  const { slot } = render({ crew: [secretRow("thr_crew", "Implement")] });
  const card = await slot.findByTestId("captain-needs-you");
  expect(card.textContent).toContain("Implement needs secrets: LINEAR_API_KEY, LINEAR_TEAM");
  expect(card.textContent).toContain("Linear API access for the sync");
  expect(card.textContent).toContain("Captain never sees the value");
  act(() => slot.getByRole("button", { name: "Add secrets" }).click());
  expect(slot.inspection.navigateCalls).toEqual([
    { method: "toThread", threadId: "thr_crew", options: { split: true } },
  ]);
});

test("the Captain's own secret request focuses its form under the banner", async () => {
  const { slot } = render({ crew: [secretRow(CAPTAIN, "Captain")] });
  const card = await slot.findByTestId("captain-needs-you");
  expect(card.textContent).toContain("Captain needs secrets: LINEAR_API_KEY, LINEAR_TEAM");
  // bb's form, collapsed, in the composer the banner sits in.
  const composer = card.closest("[data-app-composer]") ?? document.body;
  const form = document.createElement("div");
  form.setAttribute("data-test-form", "");
  form.setAttribute("data-testid", "plugin-request-banner");
  form.setAttribute("data-request-kind", "scott-secrets/secret-request");
  const toggle = document.createElement("button");
  toggle.setAttribute("aria-expanded", "false");
  toggle.addEventListener("click", () => {
    const input = document.createElement("input");
    input.id = "secret-field";
    form.append(input);
    toggle.setAttribute("aria-expanded", "true");
  });
  form.append(toggle);
  composer.append(form);
  act(() => slot.getByRole("button", { name: "Add secrets" }).click());
  await waitFor(() => expect(document.activeElement?.id).toBe("secret-field"));
  expect(slot.inspection.navigateCalls).toEqual([]);
});

test("the Captain's own secret request opens its thread when no form is on screen", async () => {
  const { slot } = render({ crew: [secretRow(CAPTAIN, "Captain")] });
  await slot.findByTestId("captain-needs-you");
  act(() => slot.getByRole("button", { name: "Add secrets" }).click());
  expect(slot.inspection.navigateCalls).toEqual([
    { method: "toThread", threadId: CAPTAIN, options: { split: true } },
  ]);
});

test("a headless browser session shows its live frame from browser-automation", async () => {
  const preview = vi.fn(async () => ({
    session: { state: "ready", backend: "local" },
    frame: {
      sequence: 3,
      mimeType: "image/jpeg",
      data: "AAAA",
      width: 640,
      height: 360,
      url: "https://expo.dev/login",
      title: "Log in — Expo",
    },
  }));
  const sdk = {
    plugins: {
      callRpc: async (
        args: { outputSchema: { parse: (v: unknown) => unknown } } & Record<string, unknown>,
      ) => {
        const value = await preview();
        await new Promise((resolve) => setTimeout(resolve, 50));
        return args.outputSchema.parse(value);
      },
    },
  };
  const ask: QueueItem = {
    ...plainAccess,
    browser: { sessionId: SESSION, threadId: "thr_crew", hostId: "host_dev", backend: "local" },
  } as QueueItem;
  const { slot } = render({ asks: [ask] }, { sdk });
  const image = await slot.findByRole("img", { name: "Live view of Log in — Expo" });
  expect(image.getAttribute("src")).toBe("data:image/jpeg;base64,AAAA");
  expect(slot.getByRole("figure").textContent).toContain("Live");
  expect(slot.inspection.sdkCalls).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        method: "plugins.callRpc",
        args: [
          expect.objectContaining({
            pluginId: "browser-automation",
            method: "preview",
            input: expect.objectContaining({ threadId: "thr_crew", sessionId: SESSION }),
          }),
        ],
      }),
    ]),
  );
  const open = slot.getByRole("button", { name: "Open browser" });
  expect(open.className).toContain("bg-(--foreground)");
  act(() => open.click());
  expect(slot.inspection.navigateCalls).toEqual([
    { method: "toThread", threadId: "thr_crew", options: { split: true } },
  ]);
});

test("a desktop browser session opens its thread beside and selects the session's tab", async () => {
  const revealTab = vi.fn(async () => ({ ok: true }));
  const scope = {
    hostId: "host_dev",
    instanceId: "inst_1",
    generation: "g1",
    threadId: "thr_crew",
  };
  const sdk = {
    experimental_desktopBrowsers: {
      listInstances: async () => ({
        instances: [{ instanceId: "inst_1", generation: "g1", label: "bb" }],
      }),
      listTabs: async () => ({
        tabs: [
          {
            tabId: "tab_other",
            control: null,
            threadId: "thr_crew",
            title: "",
            url: "",
            presentation: "reveal",
          },
          {
            tabId: "tab_session",
            control: { controllerLabel: "browser-automation", expiresAt: NOW + 1, leaseId: "l" },
            threadId: "thr_crew",
            title: "Log in — Expo",
            url: "https://expo.dev/login",
            presentation: "reveal",
          },
        ],
      }),
      revealTab,
    },
  };
  const note = blockerNote({
    browser: { sessionId: SESSION, threadId: "thr_crew", hostId: "host_dev", backend: "desktop" },
  });
  const { slot } = render({ notes: [note] }, { sdk });
  await slot.findByTestId("captain-needs-you");
  expect(slot.queryByRole("figure")).toBeNull();
  act(() => slot.getByRole("button", { name: "Open browser" }).click());
  expect(slot.inspection.navigateCalls).toEqual([
    { method: "toThread", threadId: "thr_crew", options: { split: true } },
  ]);
  await waitFor(() => expect(revealTab).toHaveBeenCalledWith({ ...scope, tabId: "tab_session" }));
});

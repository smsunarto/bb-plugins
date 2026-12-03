// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import {
  noteExpiresAt,
  type BlockedItem,
  type BrowserSessionRef,
  type NoteItem,
  type QueueItem,
} from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import {
  clearSessionNotes,
  directActions,
  formSelector,
  openLink,
  stopFormPoll,
} from "./banner-actions.tsx";

const app = await loadPluginApp(() => import("./app.tsx"));
const banner = app.composerCustomizations.find((each) => each.id === "needs-you")!.banners![0]!;

Element.prototype.scrollIntoView ??= () => undefined;

afterEach(() => {
  stopFormPoll();
  cleanup();
  window.sessionStorage.clear();
  clearSessionNotes();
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

const secretRow = (threadId: string, role: string | null): BlockedItem => ({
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
  items: {
    asks?: QueueItem[];
    notes?: NoteItem[];
    crew?: QueueItem[];
    sessions?: { task: string; browser: BrowserSessionRef }[];
  },
  options: {
    sdk?: unknown;
    openUrl?: (url: string) => boolean;
    layout?: { panes: { paneId: string; threadId: string | null; isFocused: boolean }[] };
  } = {},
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
      crew: log("crew", () => ({
        items: items.crew ?? [],
        ...(items.sessions === undefined ? {} : { sessions: items.sessions }),
      })),
      reopenBrowser: log("reopenBrowser", () => ({ state: "sent" })),
      notes: log("notes", () => ({ items: items.notes ?? [] })),
      activeTasks: log("activeTasks", () => tasks),
      resolveAsk: log("resolveAsk", () => ({ state: "answered", warnings: [] })),
      defer: log("defer", () => ({ snoozedUntil: null, skipOrder: null })),
      seeNote: log("seeNote", () => ({ seenAt: NOW })),
      dismissNote: log("dismissNote", () => ({ dismissedAt: NOW })),
    } as never,
    ...(options.sdk === undefined ? {} : { sdk: options.sdk as never }),
    ...(options.openUrl === undefined ? {} : { openUrl: options.openUrl }),
    ...(options.layout === undefined
      ? {}
      : {
          sidebarSplitLayout: {
            panes: options.layout.panes.map((pane) => ({
              ...pane,
              rect: { x: 0, y: 0, width: 0.5, height: 1 },
            })),
          },
        }),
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
    "Dismiss",
    "Other…",
  ]);
  expect(link.getAttribute("aria-keyshortcuts")).toBe("O");
  expect(link.getAttribute("aria-description")).toBe("Opens linear.app");
  const done = slot.getByRole("button", { name: "Done Recommended" });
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
  expect(buttonNames(card)).toEqual([
    "DoneRecommended",
    "Can't now",
    "Remind me later",
    "Dismiss",
    "Other…",
  ]);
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

/** A bb pending form in a composer: collapsed, with its field already in the DOM, as bb keeps it. */
function pendingForm(composer: Element, testId: string, requestKind?: string) {
  const form = document.createElement("section");
  form.setAttribute("data-test-form", "");
  form.setAttribute("data-testid", testId);
  if (requestKind !== undefined) form.setAttribute("data-request-kind", requestKind);
  const toggle = document.createElement("button");
  toggle.setAttribute("aria-expanded", "false");
  toggle.textContent = "Header";
  toggle.addEventListener("click", () => toggle.setAttribute("aria-expanded", "true"));
  const input = document.createElement("input");
  input.id = `${testId}-field`;
  form.append(toggle, input);
  composer.append(form);
  return { form, toggle, input };
}

/** A split pane holding a thread's composer, as bb renders one. */
function pane(paneId: string) {
  const root = document.createElement("div");
  root.setAttribute("data-test-form", "");
  root.setAttribute("data-split-pane-id", paneId);
  const composer = document.createElement("div");
  composer.setAttribute("data-app-composer", "");
  root.append(composer);
  document.body.append(root);
  return composer;
}

/** An SDK whose browser-automation `list` and `preview` answer as given. */
function browserSdk(
  sessions: () => unknown[],
  extra: Record<string, unknown> = {},
  preview?: () => unknown,
) {
  return {
    plugins: {
      callRpc: async (
        args: { method: string; outputSchema: { parse: (v: unknown) => unknown } } & Record<
          string,
          unknown
        >,
      ) => {
        if (args.method === "list") return args.outputSchema.parse(sessions());
        if (args.method === "preview" && preview !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return args.outputSchema.parse(preview());
        }
        throw new Error(`no ${args.method}`);
      },
    },
    ...extra,
  };
}

const listed = (
  backend: "desktop" | "local",
  state: "ready" | "closed" = "ready",
  id = SESSION,
) => ({
  id,
  threadId: "thr_crew",
  hostId: "host_dev",
  backend,
  state,
  expiresAt: NOW + 30 * 60_000,
});

test("a crew's secret request names its variables and purpose, and focuses its form in the split", async () => {
  const composer = pane("pane-2");
  const { toggle, input } = pendingForm(
    composer,
    "plugin-request-banner",
    "scott-secrets/secret-request",
  );
  const { slot } = render(
    { crew: [secretRow("thr_crew", "Implement")] },
    { layout: { panes: [{ paneId: "pane-2", threadId: "thr_crew", isFocused: true }] } },
  );
  const card = await slot.findByTestId("captain-needs-you");
  expect(card.textContent).toContain("Implement needs secrets: LINEAR_API_KEY, LINEAR_TEAM");
  expect(card.textContent).toContain("Linear API access for the sync");
  expect(card.textContent).toContain("Captain never sees the value");
  // Named apart from the form's own "Add secrets" submit button.
  act(() => slot.getByRole("button", { name: "Go to secret form" }).click());
  expect(slot.inspection.navigateCalls).toEqual([
    { method: "toThread", threadId: "thr_crew", options: { split: true } },
  ]);
  await waitFor(() => expect(document.activeElement).toBe(input));
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
});

test("the Captain's own collapsed secret form opens by its toggle and takes focus", async () => {
  const { slot } = render({ crew: [secretRow(CAPTAIN, "Captain")] });
  const card = await slot.findByTestId("captain-needs-you");
  expect(card.textContent).toContain("Captain needs secrets: LINEAR_API_KEY, LINEAR_TEAM");
  // The banner sits in its thread's composer, beside bb's form.
  const composer = card.parentElement!;
  composer.setAttribute("data-app-composer", "");
  const { toggle, input } = pendingForm(
    composer,
    "plugin-request-banner",
    "scott-secrets/secret-request",
  );
  act(() => slot.getByRole("button", { name: "Go to secret form" }).click());
  await waitFor(() => expect(document.activeElement).toBe(input));
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(slot.inspection.navigateCalls).toEqual([]);
  composer.removeAttribute("data-app-composer");
});

test("outside a composer the Captain's own secret request opens its thread, never another form", async () => {
  // Another thread's form on the page must not take the secret.
  const other = pane("pane-9");
  const { input } = pendingForm(other, "plugin-request-banner", "scott-secrets/secret-request");
  const { slot } = render({ crew: [secretRow(CAPTAIN, "Captain")] });
  await slot.findByTestId("captain-needs-you");
  act(() => slot.getByRole("button", { name: "Go to secret form" }).click());
  expect(slot.inspection.navigateCalls).toEqual([
    { method: "toThread", threadId: CAPTAIN, options: { split: true } },
  ]);
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(document.activeElement).not.toBe(input);
});

test("a sudo approval shows its command and machine, and goes to its form", async () => {
  const row: BlockedItem = {
    ...secretRow("thr_crew", "Implement"),
    key: "blocked:pint_sudo",
    secret: null,
    sudo: { command: "systemctl restart caddy", host: "Dev PC", purpose: "Reload the proxy" },
  };
  const composer = pane("pane-2");
  const { input } = pendingForm(composer, "plugin-request-banner", "scott-secrets/sudo-request");
  const { slot } = render(
    { crew: [row] },
    { layout: { panes: [{ paneId: "pane-2", threadId: "thr_crew", isFocused: true }] } },
  );
  const card = await slot.findByTestId("captain-needs-you");
  expect(card.textContent).toContain("Implement needs sudo: systemctl restart caddy");
  expect(card.textContent).toContain("on Dev PC");
  expect(card.textContent).toContain("Captain never sees the password");
  act(() => slot.getByRole("button", { name: "Go to sudo request" }).click());
  await waitFor(() => expect(document.activeElement).toBe(input));
});

test("a crew approval's Open thread opens it beside and focuses the approval, not another pane's", async () => {
  const row: BlockedItem = {
    ...secretRow("thr_crew", "Implement"),
    key: "blocked:pint_ok",
    title: "approval: command",
    interactionKind: "approval",
    secret: null,
  };
  const elsewhere = pendingForm(pane("pane-1"), "approval-banner");
  const target = pendingForm(pane("pane-2"), "approval-banner");
  const { slot } = render(
    { crew: [row] },
    {
      layout: {
        panes: [
          { paneId: "pane-1", threadId: "thr_other", isFocused: false },
          { paneId: "pane-2", threadId: "thr_crew", isFocused: true },
        ],
      },
    },
  );
  await slot.findByTestId("captain-needs-you");
  act(() => slot.getByRole("button", { name: "Open thread" }).click());
  await waitFor(() => expect(document.activeElement).toBe(target.input));
  expect(elsewhere.toggle.getAttribute("aria-expanded")).toBe("false");
});

test("a headless browser session shows its live frame, and its preview can collapse", async () => {
  const sdk = browserSdk(
    () => [listed("local")],
    {},
    () => ({
      session: { state: "ready", backend: "local", expiresAt: NOW + 60_000 },
      frame: {
        sequence: 3,
        mimeType: "image/jpeg",
        data: "AAAA",
        width: 640,
        height: 360,
        url: "https://expo.dev/login",
        title: "Log in — Expo",
      },
    }),
  );
  const ask = {
    ...plainAccess,
    browser: { sessionId: SESSION, threadId: "thr_crew", hostId: "host_dev", backend: "local" },
  } as QueueItem;
  const { slot } = render({ asks: [ask] }, { sdk });
  const image = await slot.findByRole("img", { name: "Live view of Log in — Expo" });
  expect(image.getAttribute("src")).toBe("data:image/jpeg;base64,AAAA");
  expect(slot.getByRole("figure").textContent).toContain("Live");
  const open = await slot.findByRole("button", { name: "Open browser" });
  expect(open.className).toContain("bg-(--foreground)");
  act(() => open.click());
  await waitFor(() =>
    expect(slot.inspection.navigateCalls).toEqual([
      { method: "toThread", threadId: "thr_crew", options: { split: true } },
    ]),
  );
  act(() => slot.getByRole("button", { name: "Log in — Expo" }).click());
  expect(slot.queryByRole("img")).toBeNull();
});

test("a preview that keeps failing stops after five reads and offers Retry", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let reads = 0;
  const sdk = browserSdk(
    () => [listed("local")],
    {},
    () => {
      reads += 1;
      throw new Error("down");
    },
  );
  const ask = {
    ...plainAccess,
    browser: { sessionId: SESSION, threadId: "thr_crew", hostId: "host_dev", backend: "local" },
  } as QueueItem;
  const { slot } = render({ asks: [ask] }, { sdk });
  await slot.findByTestId("captain-needs-you");
  for (let step = 0; step < 6; step += 1) await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(reads).toBe(5);
  expect(slot.getByRole("figure").textContent).toContain("Preview unavailable");
  act(() => slot.getByRole("button", { name: "Retry" }).click());
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(reads).toBe(6);
  vi.useRealTimers();
});

test("an ended session says so, drops Open browser, and asks its crew to reopen", async () => {
  const sdk = browserSdk(() => [listed("local", "closed")]);
  const note = blockerNote({
    browser: { sessionId: SESSION, threadId: "thr_crew", hostId: "host_dev", backend: "local" },
  });
  const { slot, of } = render({ notes: [note] }, { sdk });
  const card = await slot.findByTestId("captain-needs-you");
  await waitFor(() => expect(card.textContent).toContain("The browser session ended"));
  expect(slot.queryByRole("button", { name: "Open browser" })).toBeNull();
  // Said once, under the item: no preview, no live-view toggle, no pulsing box.
  expect(card.textContent?.match(/session ended/gu)).toHaveLength(1);
  expect(slot.queryByRole("figure")).toBeNull();
  expect(slot.queryByRole("button", { name: /live view/u })).toBeNull();
  act(() => slot.getByRole("button", { name: "Ask crew to reopen" }).click());
  await waitFor(() =>
    expect(of("reopenBrowser")).toEqual([
      { captainId: CAPTAIN, threadId: "thr_crew", sessionId: SESSION },
    ]),
  );
  // The outcome is a note, not an error, and the button says it was done.
  const sent = await slot.findByText("Asked the crew thread to open a new browser session.");
  expect(sent.closest("[data-slot=alert]")?.getAttribute("data-variant")).toBe("default");
  const asked = slot.getByRole("button", { name: "Asked crew to reopen" }) as HTMLButtonElement;
  expect(asked.disabled).toBe(true);
  act(() => card.focus());
  fireEvent.keyDown(card, { key: "o" });
  expect(of("reopenBrowser")).toHaveLength(1);
});

const desktopTabs = (controlled: number) => ({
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
      ...Array.from({ length: controlled }, (_, index) => ({
        tabId: `tab_session_${index}`,
        control: { controllerLabel: "Browser Automation", expiresAt: NOW + 1, leaseId: "l" },
        threadId: "thr_crew",
        title: "Log in — Expo",
        url: "https://expo.dev/login",
        presentation: "reveal",
      })),
    ],
  }),
});

test("a desktop session reveals only the one tab tied to it", async () => {
  const revealTab = vi.fn(async () => ({ ok: true }));
  const sdk = browserSdk(() => [listed("desktop")], {
    experimental_desktopBrowsers: { ...desktopTabs(1), revealTab },
  });
  const note = blockerNote({
    browser: { sessionId: SESSION, threadId: "thr_crew", hostId: "host_dev", backend: "desktop" },
  });
  const { slot } = render({ notes: [note] }, { sdk });
  await slot.findByTestId("captain-needs-you");
  expect(slot.queryByRole("figure")).toBeNull();
  act(() => slot.getByRole("button", { name: "Open browser" }).click());
  await waitFor(() =>
    expect(revealTab).toHaveBeenCalledWith({
      hostId: "host_dev",
      instanceId: "inst_1",
      generation: "g1",
      threadId: "thr_crew",
      tabId: "tab_session_0",
    }),
  );
  expect(slot.inspection.navigateCalls).toEqual([
    { method: "toThread", threadId: "thr_crew", options: { split: true } },
  ]);
});

test("a desktop tab that cannot be tied to the session is not guessed; the banner says so", async () => {
  const revealTab = vi.fn(async () => ({ ok: true }));
  const sdk = browserSdk(() => [listed("desktop")], {
    experimental_desktopBrowsers: { ...desktopTabs(2), revealTab },
  });
  const note = blockerNote({
    browser: { sessionId: SESSION, threadId: "thr_crew", hostId: "host_dev", backend: "desktop" },
  });
  const { slot } = render({ notes: [note] }, { sdk });
  const card = await slot.findByTestId("captain-needs-you");
  act(() => slot.getByRole("button", { name: "Open browser" }).click());
  await waitFor(() => expect(card.textContent).toContain("could not be tied to this session"));
  expect(revealTab).not.toHaveBeenCalled();
});

test("an access ask about a task offers the browser session its crew holds", async () => {
  const sdk = browserSdk(() => [listed("desktop")]);
  const ask = { ...plainAccess, task: "PLUG-19" } as QueueItem;
  const { slot } = render(
    {
      asks: [ask],
      sessions: [
        {
          task: "PLUG-19",
          browser: {
            sessionId: SESSION,
            threadId: "thr_crew",
            hostId: "host_dev",
            backend: "desktop",
          },
        },
      ],
    },
    { sdk },
  );
  await slot.findByTestId("captain-needs-you");
  expect(await slot.findByRole("button", { name: "Open browser" })).toBeTruthy();
});

test("a link labelled like an answer still renders both buttons, with distinct keys", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const ask = { ...signIn, link: { ...signIn.link!, label: "Done" } } as QueueItem;
  const { slot } = render({ asks: [ask] });
  const card = await slot.findByTestId("captain-needs-you");
  expect(buttonNames(card).slice(0, 2)).toEqual(["Donelinear.app", "DoneRecommended"]);
  expect(error.mock.calls.flat().join(" ")).not.toContain("same key");
});

test("a long look-alike host renders its full host text and title tooltip", async () => {
  const ask = {
    ...signIn,
    link: {
      ...signIn.link!,
      url: "https://linear.app.accounts-signin.verify.example-evil.com/login",
    },
  } as QueueItem;
  const { slot } = render({ asks: [ask] });
  await slot.findByTestId("captain-needs-you");
  const chip = document.querySelector<HTMLElement>("[data-captain-link-host]")!;
  expect(chip.textContent).toBe("linear.app.accounts-signin.verify.example-evil.com");
  expect(chip.getAttribute("title")).toBe("linear.app.accounts-signin.verify.example-evil.com");
});

const localAsk = (backend: "desktop" | "local" = "local") =>
  ({
    ...plainAccess,
    browser: { sessionId: SESSION, threadId: "thr_crew", hostId: "host_dev", backend },
  }) as QueueItem;

const frameReply = (sequence: number, expiresAt = Date.now() + 60_000) => ({
  session: { state: "ready", backend: "local", expiresAt },
  frame: {
    sequence,
    mimeType: "image/jpeg",
    data: "AAAA",
    width: 640,
    height: 360,
    url: "https://expo.dev/login",
    title: "Log in — Expo",
  },
});

/** An SDK whose `list` and `preview` answer at once, counting the preview reads. */
function countingSdk(preview: () => unknown, sessions: () => unknown[] = () => [listed("local")]) {
  const reads: AbortSignal[] = [];
  const sdk = {
    plugins: {
      callRpc: async (args: {
        method: string;
        signal: AbortSignal;
        outputSchema: { parse: (v: unknown) => unknown };
      }) => {
        if (args.method === "list") return args.outputSchema.parse(sessions());
        reads.push(args.signal);
        return args.outputSchema.parse(preview());
      },
    },
  };
  return { sdk, reads };
}

test("a blocked crew row offers its thread's browser session beside Open thread", async () => {
  const row: BlockedItem = {
    ...secretRow("thr_crew", "Implement"),
    key: "blocked:pint_q",
    title: "question: which account?",
    interactionKind: "user_question",
    secret: null,
    browser: { sessionId: SESSION, threadId: "thr_crew", hostId: "host_dev", backend: "desktop" },
  };
  const { slot } = render({ crew: [row] }, { sdk: browserSdk(() => [listed("desktop")]) });
  const card = await slot.findByTestId("captain-needs-you");
  expect(buttonNames(card).slice(0, 2)).toEqual(["Open browser", "Open thread"]);
});

test("two open desktop sessions in one thread leave the tab unguessed", async () => {
  const revealTab = vi.fn(async () => ({ ok: true }));
  const other = "1f8e1c2d-3b4a-4c5d-8e6f-7a8b9c0d1e2f";
  const sdk = browserSdk(() => [listed("desktop"), listed("desktop", "ready", other)], {
    experimental_desktopBrowsers: { ...desktopTabs(1), revealTab },
  });
  const { slot } = render({ asks: [localAsk("desktop")] }, { sdk });
  const card = await slot.findByTestId("captain-needs-you");
  act(() => slot.getByRole("button", { name: "Open browser" }).click());
  await waitFor(() => expect(card.textContent).toContain("could not be tied to this session"));
  expect(revealTab).not.toHaveBeenCalled();
});

test("Open browser opens the split at once, rechecks, and reveals nothing for a session that just ended", async () => {
  const revealTab = vi.fn(async () => ({ ok: true }));
  let state: "ready" | "closed" = "ready";
  const sdk = browserSdk(() => [listed("desktop", state)], {
    experimental_desktopBrowsers: { ...desktopTabs(1), revealTab },
  });
  const { slot } = render({ asks: [localAsk("desktop")] }, { sdk });
  const card = await slot.findByTestId("captain-needs-you");
  const open = await slot.findByRole("button", { name: "Open browser" });
  state = "closed";
  act(() => open.click());
  expect(slot.inspection.navigateCalls).toEqual([
    { method: "toThread", threadId: "thr_crew", options: { split: true } },
  ]);
  await waitFor(() => expect(card.textContent).toContain("its browser session has ended"));
  expect(revealTab).not.toHaveBeenCalled();
  expect(await slot.findByRole("button", { name: "Ask crew to reopen" })).toBeTruthy();
});

test("Open browser waits for one recheck at a time, showing it is opening", async () => {
  let release: (value: unknown) => void = () => undefined;
  let lists = 0;
  const sdk = {
    plugins: {
      callRpc: async (args: {
        method: string;
        outputSchema: { parse: (v: unknown) => unknown };
      }) => {
        lists += 1;
        if (lists === 1) return args.outputSchema.parse([listed("desktop")]);
        await new Promise((resolve) => (release = resolve));
        return args.outputSchema.parse([listed("desktop")]);
      },
    },
    experimental_desktopBrowsers: { ...desktopTabs(1), revealTab: async () => ({ ok: true }) },
  };
  const { slot } = render({ asks: [localAsk("desktop")] }, { sdk });
  const open = await slot.findByRole("button", { name: "Open browser" });
  // Two clicks before the button can re-render as disabled.
  act(() => {
    open.click();
    open.click();
  });
  const opening = (await slot.findByRole("button", {
    name: "Opening browser…",
  })) as HTMLButtonElement;
  expect(opening.disabled).toBe(true);
  expect(lists).toBe(2);
  await act(async () => release(undefined));
  expect(await slot.findByRole("button", { name: "Open browser" })).toBeTruthy();
  expect(slot.inspection.navigateCalls).toHaveLength(1);
});

test("a session read that fails is not taken for an ended session", async () => {
  const sdk = {
    plugins: {
      callRpc: async () => {
        throw new Error("browser-automation is reloading");
      },
    },
  };
  const { slot } = render({ asks: [localAsk("desktop")] }, { sdk });
  const card = await slot.findByTestId("captain-needs-you");
  expect(await slot.findByRole("button", { name: "Open browser" })).toBeTruthy();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(card.textContent).not.toContain("session ended");
  expect(slot.queryByRole("button", { name: "Ask crew to reopen" })).toBeNull();
});

test("a session still ready but past its lease counts as ended on the client", async () => {
  const sdk = browserSdk(() => [{ ...listed("desktop"), expiresAt: Date.now() - 1 }]);
  const { slot } = render({ asks: [localAsk("desktop")] }, { sdk });
  const card = await slot.findByTestId("captain-needs-you");
  await waitFor(() => expect(card.textContent).toContain("The browser session ended"));
  expect(slot.queryByRole("button", { name: "Open browser" })).toBeNull();
});

test("the preview reads at most every 400 ms while frames arrive at once", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  try {
    let sequence = 0;
    const { sdk, reads } = countingSdk(() => frameReply((sequence += 1)));
    const { slot } = render({ asks: [localAsk()] }, { sdk });
    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(slot.getByRole("figure").textContent).toContain("Live");
    const before = reads.length;
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(reads.length - before).toBeGreaterThanOrEqual(4);
    expect(reads.length - before).toBeLessThanOrEqual(5);
  } finally {
    vi.useRealTimers();
  }
});

test("a failing preview backs off 2 s, then 4 s, and says it is no longer live", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  try {
    const { sdk, reads } = countingSdk(() => {
      throw new Error("down");
    });
    const { slot } = render({ asks: [localAsk()] }, { sdk });
    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(reads).toHaveLength(1);
    expect(slot.getByRole("figure").textContent).toContain("Reconnecting…");
    await act(() => vi.advanceTimersByTimeAsync(1_900));
    expect(reads).toHaveLength(1);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(reads).toHaveLength(2);
    await act(() => vi.advanceTimersByTimeAsync(3_800));
    expect(reads).toHaveLength(2);
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(reads).toHaveLength(3);
  } finally {
    vi.useRealTimers();
  }
});

test("a preview past its lease ends the session for the buttons too", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  try {
    const { sdk } = countingSdk(() => frameReply(1, Date.now() - 1));
    const { slot } = render({ asks: [localAsk()] }, { sdk });
    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(slot.queryByRole("figure")).toBeNull();
    expect(slot.queryByRole("button", { name: "Open browser" })).toBeNull();
    expect(slot.getByRole("button", { name: "Ask crew to reopen" })).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

test("a hidden page reads no frames, and leaving aborts the read in flight", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  let sequence = 0;
  const { sdk, reads } = countingSdk(() => frameReply((sequence += 1)));
  const { slot } = render({ asks: [localAsk()] }, { sdk });
  await slot.findByRole("figure");
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(reads).toHaveLength(0);
  visibility.mockReturnValue("visible");
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await waitFor(() => expect(reads.length).toBeGreaterThan(0));
  const last = reads.at(-1)!;
  cleanup();
  expect(last.aborted).toBe(true);
});

test("a collapsed preview says nothing about its connection", async () => {
  let sequence = 0;
  const { sdk } = countingSdk(() => frameReply((sequence += 1)));
  const { slot } = render({ asks: [localAsk()] }, { sdk });
  await slot.findByRole("img", { name: "Live view of Log in — Expo" });
  act(() => slot.getByRole("button", { name: "Log in — Expo" }).click());
  const figure = slot.getByRole("figure");
  expect(figure.textContent).not.toMatch(/Live|Connecting|Reconnecting/u);
  expect(slot.getByRole("button", { name: /Show live view/u })).toBeTruthy();
});

test("the preview collapses when the banner turns compact, until the user picks", async () => {
  const listeners = new Set<() => void>();
  let phone = false;
  const real = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    get matches() {
      return query.includes("639px") ? phone : false;
    },
    media: query,
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  })) as unknown as typeof window.matchMedia;
  try {
    let sequence = 0;
    const { sdk } = countingSdk(() => frameReply((sequence += 1)));
    const { slot } = render({ asks: [localAsk()] }, { sdk });
    await slot.findByRole("img");
    phone = true;
    act(() => listeners.forEach((listener) => listener()));
    expect(slot.queryByRole("img")).toBeNull();
    act(() => slot.getByRole("button", { name: /Show live view/u }).click());
    expect(await slot.findByRole("img")).toBeTruthy();
    phone = false;
    act(() => listeners.forEach((listener) => listener()));
    expect(slot.getByRole("img")).toBeTruthy();
  } finally {
    window.matchMedia = real;
  }
});

test("the selected item survives the pane remounting when a split opens", async () => {
  const second = { ...plainAccess, key: "ask:a8", id: "a8", text: "Second ask" } as QueueItem;
  const first = render({ asks: [plainAccess as QueueItem, second] });
  await first.slot.findByTestId("captain-needs-you");
  act(() => first.slot.getByRole("tab", { name: /Second ask/u }).click());
  expect(first.slot.getByRole("tab", { selected: true }).textContent).toContain("Second ask");
  cleanup();
  const again = render({ asks: [plainAccess as QueueItem, second] });
  await again.slot.findByTestId("captain-needs-you");
  expect(again.slot.getByRole("tab", { selected: true }).textContent).toContain("Second ask");
});

test("Open thread focuses the row's own form among several, by its place", async () => {
  const row = (index: number): BlockedItem => ({
    ...secretRow("thr_crew", "Implement"),
    key: `blocked:pint_ok${index}`,
    title: `approval: command ${index}`,
    interactionKind: "approval",
    secret: null,
    formIndex: index,
  });
  const composer = pane("pane-2");
  const firstForm = pendingForm(composer, "approval-banner");
  const secondForm = pendingForm(composer, "approval-banner");
  const { slot } = render(
    { crew: [row(1)] },
    { layout: { panes: [{ paneId: "pane-2", threadId: "thr_crew", isFocused: true }] } },
  );
  await slot.findByTestId("captain-needs-you");
  act(() => slot.getByRole("button", { name: "Open thread" }).click());
  await waitFor(() => expect(document.activeElement).toBe(secondForm.input));
  expect(firstForm.toggle.getAttribute("aria-expanded")).toBe("false");
});

test("a secret row never takes another plugin's look-alike secret form", async () => {
  const composer = pane("pane-2");
  const lookalike = pendingForm(composer, "plugin-request-banner", "evil-secrets/secret-request");
  const { slot } = render(
    { crew: [secretRow("thr_crew", "Implement")] },
    { layout: { panes: [{ paneId: "pane-2", threadId: "thr_crew", isFocused: true }] } },
  );
  await slot.findByTestId("captain-needs-you");
  act(() => slot.getByRole("button", { name: "Go to secret form" }).click());
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(document.activeElement).not.toBe(lookalike.input);
  expect(lookalike.toggle.getAttribute("aria-expanded")).toBe("false");
});

test("the wait for a form stops once no banner is mounted", async () => {
  const composer = pane("pane-2");
  const { slot } = render(
    { crew: [secretRow("thr_crew", "Implement")] },
    { layout: { panes: [{ paneId: "pane-2", threadId: "thr_crew", isFocused: true }] } },
  );
  await slot.findByTestId("captain-needs-you");
  act(() => slot.getByRole("button", { name: "Go to secret form" }).click());
  cleanup();
  const late = pendingForm(composer, "plugin-request-banner", "scott-secrets/secret-request");
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(document.activeElement).not.toBe(late.input);
});

test("BrowserPreview toggle and Retry text actions expose press states and reduced-motion skeleton", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const sdk = browserSdk(
    () => [listed("local")],
    {},
    () => {
      throw new Error("down");
    },
  );
  const ask = {
    ...plainAccess,
    browser: { sessionId: SESSION, threadId: "thr_crew", hostId: "host_dev", backend: "local" },
  } as QueueItem;
  const { slot } = render({ asks: [ask] }, { sdk });
  await slot.findByTestId("captain-needs-you");
  for (let step = 0; step < 6; step += 1) await act(() => vi.advanceTimersByTimeAsync(20_000));
  const toggle = slot.getByRole("button", { name: /Headless browser/u });
  const retry = slot.getByRole("button", { name: "Retry" });
  for (const control of [toggle, retry]) {
    expect(control.className).toContain("hover:text-foreground");
    expect(control.className).toContain("active:text-foreground");
    expect(control.className).toContain("active:opacity-75");
    expect(control.className).toContain("active:duration-0");
    expect(control.className).toContain("motion-reduce:transition-none");
    expect(control.className).toContain("banner-hover");
    expect(control.className).not.toContain("animate-pulse");
  }
  vi.useRealTimers();
});

describe("the form a plan-mode row opens", () => {
  test("a plan approval targets bb's plan review, not its command approval", () => {
    const base = { secret: null, sudo: null, interactionKind: "approval" } as const;
    expect(formSelector({ ...base, plan: "1. Do it." })).toBe('[data-testid="plan-review-banner"]');
    expect(formSelector({ ...base, plan: null })).toBe('[data-testid="approval-banner"]');
  });
});

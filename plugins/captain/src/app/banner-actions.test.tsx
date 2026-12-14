// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { BlockedItem, BrowserSessionRef, NoteItem, QueueItem } from "../contract/queue.ts";
import { withTaskSessions } from "./banner.tsx";
import { directActions, formSelector, openLink } from "./banner-actions.tsx";
import {
  CAPTAIN,
  cleanupBannerTest,
  deferred,
  loadCaptainSlots,
  makeAsk,
  makeBlocked,
  makeNote,
  renderCaptainBanner,
} from "../../test/app-fixtures.ts";

const { banner } = await loadCaptainSlots();
Element.prototype.scrollIntoView ??= () => undefined;

afterEach(() => {
  vi.useRealTimers();
  cleanupBannerTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.querySelectorAll("[data-test-form]").forEach((node) => node.remove());
});

const NOW = Date.now();
const SESSION = "0f8e1c2d-3b4a-4c5d-8e6f-7a8b9c0d1e2f";
const browserRef = (backend: "desktop" | "local" = "local"): BrowserSessionRef => ({
  sessionId: SESSION,
  threadId: "thr_crew",
  hostId: "host_dev",
  backend,
});
const CREW_PANE = {
  layout: { panes: [{ paneId: "pane-2", threadId: "thr_crew", isFocused: true }] },
};

const signIn: QueueItem = makeAsk({
  id: "a7",
  askKind: "access",
  text: "Sign in to Linear for the issue sync",
  detail: "1. Click **Sign in to Linear**.\n2. Sign in.\n3. Click **Done**.",
  options: ["Done", "Can't now"],
  task: null,
  since: NOW - 60_000,
  link: { url: "https://linear.app/login", label: "Sign in to Linear", bbBrowser: false },
});
const { link: _link, ...plainAccess } = signIn;
const localAsk = (backend: "desktop" | "local" = "local") =>
  ({ ...plainAccess, browser: browserRef(backend) }) as QueueItem;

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

const blockerNote = (extra: Partial<NoteItem> = {}): NoteItem =>
  makeNote({
    id: "n4",
    noteKind: "blocker",
    text: "Sign in to expo.dev on Dev Mac",
    detail: "1. Open it.\n2. Sign in.",
    since: NOW - 60_000,
    ...extra,
  });

const secretRow = (
  threadId: string,
  role: string | null,
  extra: Partial<BlockedItem> = {},
): BlockedItem =>
  makeBlocked({
    key: `blocked:pint_${threadId}`,
    threadId,
    title: "Add secrets",
    interactionKind: "plugin",
    secret: { names: ["LINEAR_API_KEY", "LINEAR_TEAM"], purpose: "Linear API access for the sync" },
    task: role === "Captain" ? null : "PLUG-19",
    role,
    since: NOW - 30_000,
    ...extra,
  });
const crewRow = (extra: Partial<BlockedItem> = {}) =>
  secretRow("thr_crew", "Implement", { secret: null, ...extra });

type RenderItems = {
  asks?: QueueItem[];
  notes?: NoteItem[];
  crew?: QueueItem[];
  sessions?: { task: string; browser: BrowserSessionRef }[];
};
type RenderOpts = {
  sdk?: unknown;
  openUrl?: (url: string) => boolean;
  layout?: { panes: { paneId: string; threadId: string | null; isFocused: boolean }[] };
};

function render(items: RenderItems, options: RenderOpts = {}) {
  const sidebarSplitLayout = options.layout && {
    panes: options.layout.panes.map((p) => ({ ...p, rect: { x: 0, y: 0, width: 0.5, height: 1 } })),
  };
  const { slot, inputsOf } = renderCaptainBanner(banner, {
    asks: items.asks,
    notes: items.notes,
    rpc: {
      crew: () => ({
        items: items.crew ?? [],
        ...(items.sessions === undefined ? {} : { sessions: items.sessions }),
      }),
    },
    sdk: options.sdk,
    openUrl: options.openUrl,
    sidebarSplitLayout,
  });
  return { slot, of: inputsOf };
}

type Slot = ReturnType<typeof render>["slot"];

async function renderCard(items: RenderItems, options: RenderOpts = {}) {
  const ctx = render(items, options);
  return { ...ctx, card: await ctx.slot.findByTestId("captain-needs-you") };
}

const buttonNames = (root: HTMLElement) =>
  [...root.querySelectorAll("[data-captain-answer-row] button")].map(
    (b) => b.getAttribute("aria-label") ?? b.textContent,
  );
const btn = (slot: Slot, name: string | RegExp) => slot.getByRole("button", { name });
const findBtn = (slot: Slot, name: string | RegExp) => slot.findByRole("button", { name });
const queryBtn = (slot: Slot, name: string | RegExp) => slot.queryByRole("button", { name });
const clickBtn = (slot: Slot, name: string | RegExp) => act(() => btn(slot, name).click());
const expanded = (el: Element) => el.getAttribute("aria-expanded");
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const spyWindowOpen = () => vi.spyOn(window, "open").mockReturnValue(null);
const expectOpened = (open: ReturnType<typeof spyWindowOpen>, url: string) =>
  expect(open).toHaveBeenCalledWith(url, "_blank", "noopener,noreferrer");
const expectSplit = (slot: Slot, threadId = "thr_crew") =>
  expect(slot.inspection.navigateCalls).toEqual([
    { method: "toThread", threadId, options: { split: true } },
  ]);

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string>,
  parent?: Element,
) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  parent?.append(node);
  return node;
}

/** A bb pending form in a composer: collapsed, with its field already in the DOM, as bb keeps it. */
function pendingForm(composer: Element, testId: string, requestKind?: string) {
  const form = el(
    "section",
    {
      "data-test-form": "",
      "data-testid": testId,
      ...(requestKind ? { "data-request-kind": requestKind } : {}),
    },
    composer,
  );
  const toggle = el("button", { "aria-expanded": "false" }, form);
  toggle.textContent = "Header";
  toggle.addEventListener("click", () => toggle.setAttribute("aria-expanded", "true"));
  const input = el("input", { id: `${testId}-field` }, form);
  return { form, toggle, input };
}

/** A split pane holding a thread's composer, as bb renders one. */
function pane(paneId: string) {
  const root = el("div", { "data-test-form": "", "data-split-pane-id": paneId }, document.body);
  return el("div", { "data-app-composer": "" }, root);
}

const mountSecretForm = (
  composer: Element = pane("pane-2"),
  kind = "scott-secrets/secret-request",
) => pendingForm(composer, "plugin-request-banner", kind);

const listed = (
  backend: "desktop" | "local",
  state: "ready" | "closed" = "ready",
  id = SESSION,
) => ({ id, threadId: "thr_crew", hostId: "host_dev", backend, state, expiresAt: NOW + 1_800_000 });

/** An SDK whose browser-automation `list` and `preview` answer as given. */
function browserSdk(
  sessions: () => unknown[],
  extra: Record<string, unknown> = {},
  preview?: () => unknown,
  delayMs = 20,
) {
  const reads: AbortSignal[] = [];
  const sdk = {
    plugins: {
      callRpc: async (args: {
        method: string;
        signal: AbortSignal;
        outputSchema: { parse: (v: unknown) => unknown };
      }) => {
        if (args.method === "list") return args.outputSchema.parse(sessions());
        if (args.method === "preview" && preview !== undefined) {
          reads.push(args.signal);
          if (delayMs > 0) await wait(delayMs);
          return args.outputSchema.parse(preview());
        }
        throw new Error(`no ${args.method}`);
      },
    },
    ...extra,
  };
  return { sdk, reads };
}

/** Render a local preview whose `list` and `preview` answer at once, counting the preview reads. */
function renderPreview(preview?: () => unknown) {
  let sequence = 0;
  const { sdk, reads } = browserSdk(
    () => [listed("local")],
    {},
    preview ?? (() => frameReply((sequence += 1))),
    0,
  );
  return { ...render({ asks: [localAsk()] }, { sdk }), reads };
}

const desktopListSdk = () => browserSdk(() => [listed("desktop")]).sdk;
const crewSecret = () => renderCard({ crew: [secretRow("thr_crew", "Implement")] }, CREW_PANE);

const desktopTabs = (controlled: number) => {
  const base = { threadId: "thr_crew", presentation: "reveal" };
  return {
    listInstances: async () => ({
      instances: [{ instanceId: "inst_1", generation: "g1", label: "bb" }],
    }),
    listTabs: async () => ({
      tabs: [
        { ...base, tabId: "tab_other", control: null, title: "", url: "" },
        ...Array.from({ length: controlled }, (_, i) => ({
          ...base,
          tabId: `tab_session_${i}`,
          control: { controllerLabel: "Browser Automation", expiresAt: NOW + 1, leaseId: "l" },
          title: "Log in — Expo",
          url: "https://expo.dev/login",
        })),
      ],
    }),
  };
};

function desktopSdk(sessions: () => unknown[], controlledTabs = 1) {
  const revealTab = vi.fn(async () => ({ ok: true }));
  const { sdk } = browserSdk(sessions, {
    experimental_desktopBrowsers: { ...desktopTabs(controlledTabs), revealTab },
  });
  return { sdk, revealTab };
}

async function renderFailingPreview(onFail?: () => void) {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { sdk } = browserSdk(
    () => [listed("local")],
    {},
    () => {
      onFail?.();
      throw new Error("down");
    },
  );
  const ctx = await renderCard({ asks: [localAsk()] }, { sdk });
  for (let step = 0; step < 6; step += 1) await tick(20_000);
  return ctx;
}

const ACCESS_BUTTONS = ["DoneRecommended", "Can't now", "Remind me later", "Dismiss", "Other…"];

test("an access ask's link is its primary button, showing the host it opens", async () => {
  const { slot, card } = await renderCard({ asks: [signIn] });
  const link = btn(slot, "Sign in to Linear linear.app");
  expect(buttonNames(card)).toEqual(["Sign in to Linearlinear.app", ...ACCESS_BUTTONS]);
  expect(link.getAttribute("aria-keyshortcuts")).toBe("O");
  expect(link.getAttribute("aria-description")).toBe("Opens linear.app");
  expect(btn(slot, "Done Recommended").getAttribute("aria-keyshortcuts")).toBe("1");
  expect(btn(slot, "Can't now").getAttribute("aria-keyshortcuts")).toBe("2");
});

test("clicking the link opens it in the default browser with no opener, and answers nothing", async () => {
  const open = spyWindowOpen();
  const { slot, of } = await renderCard({ asks: [signIn] });
  clickBtn(slot, /Sign in to Linear/u);
  expectOpened(open, "https://linear.app/login");
  expect(slot.inspection.navigateCalls).toEqual([]);
  expect(of("resolveAsk")).toEqual([]);
});

test("a bb-browser link goes to bb's openUrl, and falls back to the default browser when bb declines", async () => {
  const open = spyWindowOpen();
  const bb = { ...signIn, link: { ...signIn.link!, bbBrowser: true } };
  const first = await renderCard({ asks: [bb] }, { openUrl: () => true });
  clickBtn(first.slot, /Sign in to Linear/u);
  expect(first.slot.inspection.navigateCalls).toEqual([
    { method: "openUrl", url: "https://linear.app/login" },
  ]);
  expect(open).not.toHaveBeenCalled();
  cleanup();

  const declined = await renderCard({ asks: [bb] }, { openUrl: () => false });
  clickBtn(declined.slot, /Sign in to Linear/u);
  expectOpened(open, "https://linear.app/login");
});

test("O and Enter open the link; numbers still answer the options", async () => {
  const open = spyWindowOpen();
  const { card, of } = await renderCard({ asks: [signIn] });
  act(() => card.focus());
  fireEvent.keyDown(card, { key: "o" });
  fireEvent.keyDown(card, { key: "Enter" });
  expect(open).toHaveBeenCalledTimes(2);
  expect(of("resolveAsk")).toEqual([]);
  fireEvent.keyDown(card, { key: "1" });
  await waitFor(() => expect(of("resolveAsk")).toEqual([{ askId: "a7", answer: "Done" }]));
});

test("a link that is not https or loopback http gives no button and never opens", () => {
  const open = spyWindowOpen();
  const navigate = { openUrl: vi.fn(() => true) } as never;
  for (const url of ["javascript:alert(1)", "http://evil.example/", "https://u:p@linear.app/"]) {
    const bad = { ...signIn, link: { ...signIn.link!, url } } as QueueItem;
    expect(directActions(bad, { navigate, sdk: {} as never })).toEqual([]);
    openLink({ url, label: "x", bbBrowser: true }, navigate);
  }
  expect(open).not.toHaveBeenCalled();
});

test("an access ask without a link keeps its first option as the primary button", async () => {
  const { card } = await renderCard({ asks: [plainAccess as QueueItem] });
  expect(buttonNames(card)).toEqual(ACCESS_BUTTONS);
});

test("a blocker note's link comes before Dismiss", async () => {
  const open = spyWindowOpen();
  const note = blockerNote({
    link: { url: "https://expo.dev/login", label: "Sign in to Expo", bbBrowser: false },
  });
  const { slot, card } = await renderCard({ notes: [note] });
  expect(buttonNames(card).slice(0, 2)).toEqual(["Sign in to Expoexpo.dev", "Dismiss"]);
  clickBtn(slot, /Sign in to Expo/u);
  expectOpened(open, "https://expo.dev/login");
});

test("a crew's secret request names its variables and purpose, and focuses its form in the split", async () => {
  const { toggle, input } = mountSecretForm();
  const { slot, card } = await crewSecret();
  expect(card.textContent).toContain("Implement needs secrets: LINEAR_API_KEY, LINEAR_TEAM");
  expect(card.textContent).toContain("Linear API access for the sync");
  expect(card.textContent).toContain("Captain never sees the value");
  // Named apart from the form's own "Add secrets" submit button.
  clickBtn(slot, "Go to secret form");
  expectSplit(slot);
  await waitFor(() => expect(document.activeElement).toBe(input));
  expect(expanded(toggle)).toBe("true");
});

test("the Captain's own collapsed secret form opens by its toggle and takes focus", async () => {
  const { slot, card } = await renderCard({ crew: [secretRow(CAPTAIN, "Captain")] });
  expect(card.textContent).toContain("Captain needs secrets: LINEAR_API_KEY, LINEAR_TEAM");
  // The banner sits in its thread's composer, beside bb's form.
  const composer = card.parentElement!;
  composer.setAttribute("data-app-composer", "");
  const { toggle, input } = mountSecretForm(composer);
  clickBtn(slot, "Go to secret form");
  await waitFor(() => expect(document.activeElement).toBe(input));
  expect(expanded(toggle)).toBe("true");
  expect(slot.inspection.navigateCalls).toEqual([]);
  composer.removeAttribute("data-app-composer");
});

test("outside a composer the Captain's own secret request opens its thread, never another form", async () => {
  // Another thread's form on the page must not take the secret.
  const { input } = mountSecretForm(pane("pane-9"));
  const { slot } = await renderCard({ crew: [secretRow(CAPTAIN, "Captain")] });
  clickBtn(slot, "Go to secret form");
  expectSplit(slot, CAPTAIN);
  await wait(250);
  expect(document.activeElement).not.toBe(input);
});

test("a sudo approval shows its command and machine, and goes to its form", async () => {
  const row = crewRow({
    key: "blocked:pint_sudo",
    sudo: { command: "systemctl restart caddy", host: "Dev PC", purpose: "Reload the proxy" },
  });
  const { input } = mountSecretForm(pane("pane-2"), "scott-secrets/sudo-request");
  const { slot, card } = await renderCard({ crew: [row] }, CREW_PANE);
  expect(card.textContent).toContain("Implement needs sudo: systemctl restart caddy");
  expect(card.textContent).toContain("on Dev PC");
  expect(card.textContent).toContain("Captain never sees the password");
  clickBtn(slot, "Go to sudo request");
  await waitFor(() => expect(document.activeElement).toBe(input));
});

test("a crew approval's Open thread opens it beside and focuses the approval, not another pane's", async () => {
  const row = crewRow({
    key: "blocked:pint_ok",
    title: "approval: command",
    interactionKind: "approval",
  });
  const elsewhere = pendingForm(pane("pane-1"), "approval-banner");
  const target = pendingForm(pane("pane-2"), "approval-banner");
  const { slot } = await renderCard(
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
  clickBtn(slot, "Open thread");
  await waitFor(() => expect(document.activeElement).toBe(target.input));
  expect(expanded(elsewhere.toggle)).toBe("false");
});

test("a headless browser session shows its live frame, and its preview can collapse", async () => {
  const { sdk } = browserSdk(
    () => [listed("local")],
    {},
    () => frameReply(3, NOW + 60_000),
  );
  const { slot } = render({ asks: [localAsk()] }, { sdk });
  const image = await slot.findByRole("img", { name: "Live view of Log in — Expo" });
  expect(image.getAttribute("src")).toBe("data:image/jpeg;base64,AAAA");
  expect(slot.getByRole("figure").textContent).toContain("Live");
  const open = await findBtn(slot, "Open browser");
  expect(open.className).toContain("bg-(--foreground)");
  act(() => open.click());
  await waitFor(() => expectSplit(slot));
  clickBtn(slot, "Log in — Expo");
  expect(slot.queryByRole("img")).toBeNull();
});

test("a preview that keeps failing stops after five reads and offers Retry", async () => {
  let reads = 0;
  const { slot } = await renderFailingPreview(() => (reads += 1));
  expect(reads).toBe(5);
  expect(slot.getByRole("figure").textContent).toContain("Preview unavailable");
  clickBtn(slot, "Retry");
  await tick(100);
  expect(reads).toBe(6);
});

test("an ended session says so, drops Open browser, and asks its crew to reopen", async () => {
  const { sdk } = browserSdk(() => [listed("local", "closed")]);
  const { slot, card, of } = await renderCard(
    { notes: [blockerNote({ browser: browserRef() })] },
    { sdk },
  );
  await waitFor(() => expect(card.textContent).toContain("The browser session ended"));
  expect(queryBtn(slot, "Open browser")).toBeNull();
  // Said once, under the item: no preview, no live-view toggle, no pulsing box.
  expect(card.textContent?.match(/session ended/gu)).toHaveLength(1);
  expect(slot.queryByRole("figure")).toBeNull();
  expect(queryBtn(slot, /live view/u)).toBeNull();
  clickBtn(slot, "Ask crew to reopen");
  await waitFor(() =>
    expect(of("reopenBrowser")).toEqual([
      { captainId: CAPTAIN, threadId: "thr_crew", sessionId: SESSION },
    ]),
  );
  // The outcome is a note, not an error, and the button says it was done.
  const sent = await slot.findByText("Asked the crew thread to open a new browser session.");
  expect(sent.closest("[data-slot=alert]")?.getAttribute("data-variant")).toBe("default");
  expect((btn(slot, "Asked crew to reopen") as HTMLButtonElement).disabled).toBe(true);
  act(() => card.focus());
  fireEvent.keyDown(card, { key: "o" });
  expect(of("reopenBrowser")).toHaveLength(1);
});

test("a desktop session reveals only the one tab tied to it", async () => {
  const { sdk, revealTab } = desktopSdk(() => [listed("desktop")]);
  const { slot } = await renderCard(
    { notes: [blockerNote({ browser: browserRef("desktop") })] },
    { sdk },
  );
  expect(slot.queryByRole("figure")).toBeNull();
  clickBtn(slot, "Open browser");
  await waitFor(() =>
    expect(revealTab).toHaveBeenCalledWith({
      hostId: "host_dev",
      instanceId: "inst_1",
      generation: "g1",
      threadId: "thr_crew",
      tabId: "tab_session_0",
    }),
  );
  expectSplit(slot);
});

test.each([
  [
    "a desktop tab that cannot be tied to the session is not guessed; the banner says so",
    { notes: [blockerNote({ browser: browserRef("desktop") })] },
    () => [listed("desktop")],
    2,
  ],
  [
    "two open desktop sessions in one thread leave the tab unguessed",
    { asks: [localAsk("desktop")] },
    () => [listed("desktop"), listed("desktop", "ready", "1f8e1c2d-3b4a-4c5d-8e6f-7a8b9c0d1e2f")],
    1,
  ],
] as [string, RenderItems, () => unknown[], number][])(
  "%s",
  async (_name, items, sessions, controlledTabs) => {
    const { sdk, revealTab } = desktopSdk(sessions, controlledTabs);
    const { slot, card } = await renderCard(items, { sdk });
    clickBtn(slot, "Open browser");
    await waitFor(() => expect(card.textContent).toContain("could not be tied to this session"));
    expect(revealTab).not.toHaveBeenCalled();
  },
);

test("an access ask about a task offers the browser session its crew holds", async () => {
  const { slot } = await renderCard(
    {
      asks: [{ ...plainAccess, task: "PLUG-19" } as QueueItem],
      sessions: [{ task: "PLUG-19", browser: browserRef("desktop") }],
    },
    { sdk: desktopListSdk() },
  );
  expect(await findBtn(slot, "Open browser")).toBeTruthy();
});

test("a link labelled like an answer still renders both buttons, with distinct keys", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const { card } = await renderCard({
    asks: [{ ...signIn, link: { ...signIn.link!, label: "Done" } } as QueueItem],
  });
  expect(buttonNames(card).slice(0, 2)).toEqual(["Donelinear.app", "DoneRecommended"]);
  expect(error.mock.calls.flat().join(" ")).not.toContain("same key");
});

test("a long look-alike host renders its full host text and title tooltip", async () => {
  const host = "linear.app.accounts-signin.verify.example-evil.com";
  await renderCard({
    asks: [{ ...signIn, link: { ...signIn.link!, url: `https://${host}/login` } } as QueueItem],
  });
  const chip = document.querySelector<HTMLElement>("[data-captain-link-host]")!;
  expect(chip.textContent).toBe(host);
  expect(chip.getAttribute("title")).toBe(host);
});

test("a blocked crew row offers its thread's browser session beside Open thread", async () => {
  const row = crewRow({
    key: "blocked:pint_q",
    title: "question: which account?",
    interactionKind: "user_question",
    browser: browserRef("desktop"),
  });
  const { card } = await renderCard({ crew: [row] }, { sdk: desktopListSdk() });
  expect(buttonNames(card).slice(0, 2)).toEqual(["Open browser", "Open thread"]);
});

test("Open browser opens the split at once, rechecks, and reveals nothing for a session that just ended", async () => {
  let state: "ready" | "closed" = "ready";
  const { sdk, revealTab } = desktopSdk(() => [listed("desktop", state)]);
  const { slot, card } = await renderCard({ asks: [localAsk("desktop")] }, { sdk });
  const open = await findBtn(slot, "Open browser");
  state = "closed";
  act(() => open.click());
  expectSplit(slot);
  await waitFor(() => expect(card.textContent).toContain("its browser session has ended"));
  expect(revealTab).not.toHaveBeenCalled();
  expect(await findBtn(slot, "Ask crew to reopen")).toBeTruthy();
});

test("Open browser waits for one recheck at a time, showing it is opening", async () => {
  const gate = deferred();
  let lists = 0;
  const sdk = {
    plugins: {
      callRpc: async (args: { outputSchema: { parse: (v: unknown) => unknown } }) => {
        lists += 1;
        if (lists > 1) await gate.promise;
        return args.outputSchema.parse([listed("desktop")]);
      },
    },
    experimental_desktopBrowsers: { ...desktopTabs(1), revealTab: async () => ({ ok: true }) },
  };
  const { slot } = render({ asks: [localAsk("desktop")] }, { sdk });
  const open = await findBtn(slot, "Open browser");
  // Two clicks before the button can re-render as disabled.
  act(() => {
    open.click();
    open.click();
  });
  expect(((await findBtn(slot, "Opening browser…")) as HTMLButtonElement).disabled).toBe(true);
  expect(lists).toBe(2);
  await act(async () => gate.resolve());
  expect(await findBtn(slot, "Open browser")).toBeTruthy();
  expect(slot.inspection.navigateCalls).toHaveLength(1);
});

test("a session read that fails is not taken for an ended session", async () => {
  const sdk = {
    plugins: { callRpc: async () => Promise.reject(new Error("browser-automation is reloading")) },
  };
  const { slot, card } = await renderCard({ asks: [localAsk("desktop")] }, { sdk });
  expect(await findBtn(slot, "Open browser")).toBeTruthy();
  await wait(50);
  expect(card.textContent).not.toContain("session ended");
  expect(queryBtn(slot, "Ask crew to reopen")).toBeNull();
});

test("a session still ready but past its lease counts as ended on the client", async () => {
  const { sdk } = browserSdk(() => [{ ...listed("desktop"), expiresAt: Date.now() - 1 }]);
  const { slot, card } = await renderCard({ asks: [localAsk("desktop")] }, { sdk });
  await waitFor(() => expect(card.textContent).toContain("The browser session ended"));
  expect(queryBtn(slot, "Open browser")).toBeNull();
});

test("the preview reads at most every 400 ms while frames arrive at once", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  const { slot, reads } = renderPreview();
  await tick(50);
  expect(slot.getByRole("figure").textContent).toContain("Live");
  const before = reads.length;
  await tick(2_000);
  expect(reads.length - before).toBeGreaterThanOrEqual(4);
  expect(reads.length - before).toBeLessThanOrEqual(5);
});

test("a failing preview backs off 2 s, then 4 s, and says it is no longer live", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  const { slot, reads } = renderPreview(() => {
    throw new Error("down");
  });
  await tick(50);
  expect(reads).toHaveLength(1);
  expect(slot.getByRole("figure").textContent).toContain("Reconnecting…");
  await tick(1_900);
  expect(reads).toHaveLength(1);
  await tick(200);
  expect(reads).toHaveLength(2);
  await tick(3_800);
  expect(reads).toHaveLength(2);
  await tick(300);
  expect(reads).toHaveLength(3);
});

test("a preview past its lease ends the session for the buttons too", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  const { slot } = renderPreview(() => frameReply(1, Date.now() - 1));
  await tick(50);
  expect(slot.queryByRole("figure")).toBeNull();
  expect(queryBtn(slot, "Open browser")).toBeNull();
  expect(btn(slot, "Ask crew to reopen")).toBeTruthy();
});

test("a hidden page reads no frames, and leaving aborts the read in flight", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const { slot, reads } = renderPreview();
  await slot.findByRole("figure");
  await wait(100);
  expect(reads).toHaveLength(0);
  visibility.mockReturnValue("visible");
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  await waitFor(() => expect(reads.length).toBeGreaterThan(0));
  const last = reads.at(-1)!;
  cleanup();
  expect(last.aborted).toBe(true);
});

test("a collapsed preview says nothing about its connection", async () => {
  const { slot } = renderPreview();
  await slot.findByRole("img", { name: "Live view of Log in — Expo" });
  clickBtn(slot, "Log in — Expo");
  expect(slot.getByRole("figure").textContent).not.toMatch(/Live|Connecting|Reconnecting/u);
  expect(btn(slot, /Show live view/u)).toBeTruthy();
});

test("the preview collapses when the banner turns compact, until the user picks", async () => {
  const listeners = new Set<() => void>();
  let phone = false;
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      return query.includes("639px") ? phone : false;
    },
    media: query,
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  }));
  const { slot } = renderPreview();
  await slot.findByRole("img");
  phone = true;
  act(() => listeners.forEach((l) => l()));
  expect(slot.queryByRole("img")).toBeNull();
  clickBtn(slot, /Show live view/u);
  expect(await slot.findByRole("img")).toBeTruthy();
  phone = false;
  act(() => listeners.forEach((l) => l()));
  expect(slot.getByRole("img")).toBeTruthy();
});

test("the selected item survives the pane remounting when a split opens", async () => {
  const asks = [
    plainAccess as QueueItem,
    { ...plainAccess, key: "ask:a8", id: "a8", text: "Second ask" } as QueueItem,
  ];
  const first = await renderCard({ asks });
  act(() => first.slot.getByRole("tab", { name: /Second ask/u }).click());
  expect(first.slot.getByRole("tab", { selected: true }).textContent).toContain("Second ask");
  cleanup();
  const again = await renderCard({ asks });
  expect(again.slot.getByRole("tab", { selected: true }).textContent).toContain("Second ask");
});

test("Open thread focuses the row's own form among several, by its place", async () => {
  const row = crewRow({
    key: "blocked:pint_ok1",
    title: "approval: command 1",
    interactionKind: "approval",
    formIndex: 1,
  });
  const composer = pane("pane-2");
  const firstForm = pendingForm(composer, "approval-banner");
  const secondForm = pendingForm(composer, "approval-banner");
  const { slot } = await renderCard({ crew: [row] }, CREW_PANE);
  clickBtn(slot, "Open thread");
  await waitFor(() => expect(document.activeElement).toBe(secondForm.input));
  expect(expanded(firstForm.toggle)).toBe("false");
});

test("a secret row never takes another plugin's look-alike secret form", async () => {
  const lookalike = mountSecretForm(pane("pane-2"), "evil-secrets/secret-request");
  clickBtn((await crewSecret()).slot, "Go to secret form");
  await wait(300);
  expect(document.activeElement).not.toBe(lookalike.input);
  expect(expanded(lookalike.toggle)).toBe("false");
});

test("the wait for a form stops once no banner is mounted", async () => {
  const composer = pane("pane-2");
  clickBtn((await crewSecret()).slot, "Go to secret form");
  cleanup();
  const late = mountSecretForm(composer);
  await wait(300);
  expect(document.activeElement).not.toBe(late.input);
});

test("BrowserPreview toggle and Retry text actions expose press states and reduced-motion skeleton", async () => {
  const { slot } = await renderFailingPreview();
  const tokens =
    "hover:text-foreground active:text-foreground active:opacity-75 active:duration-0 motion-reduce:transition-none banner-hover".split(
      " ",
    );
  for (const control of [btn(slot, /Headless browser/u), btn(slot, "Retry")]) {
    for (const token of tokens) expect(control.className).toContain(token);
    expect(control.className).not.toContain("animate-pulse");
  }
});

describe("the form a plan-mode row opens", () => {
  test("a plan approval targets bb's plan review, not its command approval", () => {
    const base = { secret: null, sudo: null, interactionKind: "approval" } as const;
    expect(formSelector({ ...base, plan: "1. Do it." })).toBe('[data-testid="plan-review-banner"]');
    expect(formSelector({ ...base, plan: null })).toBe('[data-testid="approval-banner"]');
  });
});

test("banner joins by UUID even when identifiers collide or change, keeping legacy key fallback separate", () => {
  const a = "00000000-0000-4000-8000-000000000003",
    b = "00000000-0000-4000-8000-000000000042";
  const task = "BBP-3";
  const ask = makeAsk({ askKind: "access", task, issueId: a });
  const note = makeNote({ noteKind: "blocker", task, issueId: b });
  const first = { ...browserRef(), threadId: "thr_a" };
  const second = { ...browserRef(), threadId: "thr_b" };
  const legacy = { ...browserRef(), threadId: "thr_legacy" };
  for (const current of [task, "NEW-3"]) {
    const sessions = [
      { task: current, issueId: a, browser: first },
      { task, issueId: b, browser: second },
      { task, browser: legacy },
    ];
    expect(
      withTaskSessions([ask, note, makeAsk({ askKind: "access", task })], sessions),
    ).toMatchObject([
      { task, browser: first },
      { task, browser: second },
      { task, browser: legacy },
    ]);
  }
  expect(withTaskSessions([ask], [{ task, issueId: b, browser: second }])).toEqual([ask]);
});

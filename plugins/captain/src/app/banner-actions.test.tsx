// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { surface } from "@bb-plugins/ui/surface";
import type { BlockedItem, BrowserSessionRef, NoteItem, QueueItem } from "../contract/queue.ts";
import { withTaskSessions } from "../contract/queue.ts";
import { directActions, formSelector, openLink } from "./banner-actions.tsx";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN, ui: U } = A;
const { banner } = await A.loadCaptainSlots();

const resetForms = () => (
  A.cleanupBannerTest(),
  document.body.querySelectorAll("[data-test-form]").forEach((n) => n.remove())
);
afterEach(() => {
  vi.useRealTimers();
  resetForms();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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

const signIn = A.makeAsk({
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
  A.makeNote({
    id: "n4",
    noteKind: "blocker",
    text: "Sign in to expo.dev on Dev Mac",
    detail: "1. Open it.\n2. Sign in.",
    since: NOW - 60_000,
    ...extra,
  });
const secretRow = (threadId: string, role: string | null, extra: Partial<BlockedItem> = {}) =>
  A.makeBlocked({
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

function render(
  items: RenderItems,
  opts: {
    sdk?: unknown;
    openUrl?: (url: string) => boolean;
    layout?: { panes: { paneId: string; threadId: string | null; isFocused: boolean }[] };
  } = {},
) {
  const sidebarSplitLayout = opts.layout && {
    panes: opts.layout.panes.map((p) => ({ ...p, rect: { x: 0, y: 0, width: 0.5, height: 1 } })),
  };
  const { slot, inputsOf } = A.renderCaptainBanner(banner, {
    asks: items.asks,
    notes: items.notes,
    rpc: {
      crew: () => ({
        items: items.crew ?? [],
        ...(items.sessions !== undefined && { sessions: items.sessions }),
      }),
    },
    sdk: opts.sdk,
    openUrl: opts.openUrl,
    sidebarSplitLayout,
  });
  return { slot, of: inputsOf };
}

async function renderCard(items: RenderItems, opts?: Parameters<typeof render>[1]) {
  const ctx = render(items, opts);
  return { ...ctx, card: await U.findId(ctx.slot, "captain-needs-you") };
}

const spyOpen = () => vi.spyOn(window, "open").mockReturnValue(null);
const expectOpened = (open: ReturnType<typeof spyOpen>, url: string) =>
  expect(open).toHaveBeenCalledWith(url, "_blank", "noopener,noreferrer");
const expectSplit = (slot: ReturnType<typeof render>["slot"], threadId = "thr_crew") =>
  U.toThread(slot, threadId, { split: true });

/** A bb pending form in a composer: collapsed, with its field already in the DOM, as bb keeps it. */
function pendingForm(composer: Element, testId: string, requestKind?: string) {
  const form = document.createElement("section");
  form.setAttribute("data-test-form", "");
  form.setAttribute("data-testid", testId);
  if (requestKind) form.setAttribute("data-request-kind", requestKind);
  form.innerHTML = `<button aria-expanded="false">Header</button><input id="${testId}-field">`;
  const toggle = form.querySelector("button")!;
  toggle.addEventListener("click", () => toggle.setAttribute("aria-expanded", "true"));
  composer.append(form);
  return { form, toggle, input: form.querySelector("input")! };
}

/** A split pane holding a thread's composer, as bb renders one. */
function pane(paneId: string) {
  const host = document.createElement("div");
  host.setAttribute("data-test-form", "");
  host.setAttribute("data-split-pane-id", paneId);
  host.innerHTML = "<div data-app-composer></div>";
  document.body.append(host);
  return host.firstElementChild!;
}

const mountSecret = (composer: Element = pane("pane-2"), kind = "scott-secrets/secret-request") =>
  pendingForm(composer, "plugin-request-banner", kind);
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
  expiresAt: NOW + 1_800_000,
});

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
          if (delayMs > 0) await U.settle(delayMs);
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
function renderPreview(preview?: () => unknown, fakeTimers = false) {
  if (fakeTimers) vi.useFakeTimers({ shouldAdvanceTime: false });
  let seq = 0;
  const { sdk, reads } = browserSdk(
    () => [listed("local")],
    {},
    preview ?? (() => frameReply((seq += 1))),
    0,
  );
  return { ...render({ asks: [localAsk()] }, { sdk }), reads };
}

const desktopTab = (tabId: string, on: boolean) => ({
  threadId: "thr_crew",
  presentation: "reveal",
  tabId,
  control: on ? { controllerLabel: "Browser Automation", expiresAt: NOW + 1, leaseId: "l" } : null,
  title: on ? "Log in — Expo" : "",
  url: on ? "https://expo.dev/login" : "",
});
const desktopTabs = (controlled: number) => ({
  listInstances: async () => ({
    instances: [{ instanceId: "inst_1", generation: "g1", label: "bb" }],
  }),
  listTabs: async () => ({
    tabs: [
      desktopTab("tab_other", false),
      ...Array.from({ length: controlled }, (_, i) => desktopTab(`tab_session_${i}`, true)),
    ],
  }),
});

function desktopSdk(sessions: () => unknown[], controlled = 1) {
  const revealTab = vi.fn(async () => ({ ok: true }));
  const { sdk } = browserSdk(sessions, {
    experimental_desktopBrowsers: { ...desktopTabs(controlled), revealTab },
  });
  return { sdk, revealTab };
}

const withLink = (o: Partial<NonNullable<typeof signIn.link>>) =>
  ({ ...signIn, link: { ...signIn.link!, ...o } }) as QueueItem;
const blockedCard = (row: BlockedItem, opts?: Parameters<typeof render>[1]) =>
  renderCard({ crew: [row] }, opts);
const deskCard = (sdk: unknown) => renderCard({ asks: [localAsk("desktop")] }, { sdk });

const ACCESS_BUTTONS = ["DoneRecommended", "Can't now", "Other…", "Later", "Dismiss"];

test("an access link opens without answering and Done still answers", async () => {
  const open = spyOpen();
  const { slot, card, of } = await renderCard({ asks: [signIn] });
  const link = U.btn(slot, /^Sign in to Linear ?linear\.app$/u);
  expect(U.answerNames(card)).toEqual(["Sign in to Linearlinear.app", ...ACCESS_BUTTONS]);
  // The link leads: it has a row of its own above the answers, all of a phone's width.
  expect(link.parentElement!.children).toHaveLength(1);
  U.tokens(link, "max-sm:w-full bg-(--foreground)");
  expect(U.btn(slot, /^Done ?Recommended$/u).className).not.toContain("bg-(--foreground)");
  expect(U.attr(link, "aria-description")).toBe("Opens linear.app");

  fireEvent.click(link);
  expectOpened(open, "https://linear.app/login");
  expect(slot.inspection.navigateCalls).toEqual([]);
  expect(open).toHaveBeenCalledTimes(1);
  expect(of("resolveAsk")).toEqual([]);
  U.clickBtn(slot, /^Done ?Recommended$/u);
  await U.rpcInputs(of, "resolveAsk", [{ askId: "a7", answer: "Done" }]);
});

test("a bb-browser link goes to bb's openUrl, and falls back to the default browser when bb declines", async () => {
  const open = spyOpen();
  const bb = withLink({ bbBrowser: true });
  const first = await renderCard({ asks: [bb] }, { openUrl: () => true });
  U.clickBtn(first.slot, /^Sign in to Linear/u);
  U.openUrls(first.slot, "https://linear.app/login");
  expect(open).not.toHaveBeenCalled();
  cleanup();

  U.clickBtn(
    (await renderCard({ asks: [bb] }, { openUrl: () => false })).slot,
    /^Sign in to Linear/u,
  );
  expectOpened(open, "https://linear.app/login");
});

test("a link that is not https or loopback http gives no button and never opens", () => {
  const open = spyOpen();
  const navigate = { openUrl: vi.fn(() => true) } as never;
  for (const url of ["javascript:alert(1)", "http://evil.example/", "https://u:p@linear.app/"]) {
    expect(directActions(withLink({ url }), { navigate, sdk: {} as never })).toEqual([]);
    openLink({ url, label: "x", bbBrowser: true }, navigate);
  }
  expect(open).not.toHaveBeenCalled();
});

test("access ask without link, blocker note link, colliding label, and look-alike host", async () => {
  expect(U.answerNames((await renderCard({ asks: [plainAccess as QueueItem] })).card)).toEqual(
    ACCESS_BUTTONS,
  );
  cleanup();

  const open = spyOpen();
  const noteView = await renderCard({
    notes: [
      blockerNote({
        link: { url: "https://expo.dev/login", label: "Sign in to Expo", bbBrowser: false },
      }),
    ],
  });
  expect(U.answerNames(noteView.card)).toEqual(["Sign in to Expoexpo.dev", "Dismiss"]);
  U.clickBtn(noteView.slot, /Sign in to Expo/u);
  expectOpened(open, "https://expo.dev/login");
  cleanup();

  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const dup = await renderCard({ asks: [withLink({ label: "Done" })] });
  expect(U.answerNames(dup.card)).toEqual(["Donelinear.app", ...ACCESS_BUTTONS]);
  expect(error.mock.calls.flat().join(" ")).not.toContain("same key");
  cleanup();

  const host = "linear.app.accounts-signin.verify.example-evil.com";
  await renderCard({ asks: [withLink({ url: `https://${host}/login` })] });
  const chip = document.querySelector<HTMLElement>("[data-captain-link-host]")!;
  expect([chip.textContent, U.attr(chip, "title")]).toEqual([host, host]);
});

test("secret and sudo requests show details and focus their forms in split or composer, never another pane", async () => {
  const crewForm = mountSecret();
  const crew = await blockedCard(secretRow("thr_crew", "Implement"), CREW_PANE);
  U.hasText(
    crew.card,
    "Implement needs secrets: LINEAR_API_KEY, LINEAR_TEAM",
    "Linear API access for the sync",
    "Captain never sees the value",
  );
  // Named apart from the form's own "Add secrets" submit button.
  U.clickBtn(crew.slot, "Go to secret form");
  expectSplit(crew.slot);
  await U.waitFocused(crewForm.input);
  expect(U.expanded(crewForm.toggle)).toBe("true");
  resetForms();

  const cap = await blockedCard(secretRow(CAPTAIN, "Captain"));
  U.hasText(cap.card, "Captain needs secrets: LINEAR_API_KEY, LINEAR_TEAM");
  // The banner sits in its thread's composer, beside bb's form.
  const composer = cap.card.parentElement!;
  composer.setAttribute("data-app-composer", "");
  const capForm = mountSecret(composer);
  U.clickBtn(cap.slot, "Go to secret form");
  await U.waitFocused(capForm.input);
  expect(U.expanded(capForm.toggle)).toBe("true");
  expect(cap.slot.inspection.navigateCalls).toEqual([]);
  composer.removeAttribute("data-app-composer");
  resetForms();

  // Another thread's form on the page must not take the secret.
  const other = mountSecret(pane("pane-9"));
  const outside = await blockedCard(secretRow(CAPTAIN, "Captain"));
  U.clickBtn(outside.slot, "Go to secret form");
  expectSplit(outside.slot, CAPTAIN);
  await U.settle(250);
  expect(document.activeElement).not.toBe(other.input);
  resetForms();

  const sudoForm = mountSecret(pane("pane-2"), "scott-secrets/sudo-request");
  const sudo = await blockedCard(
    crewRow({
      key: "blocked:pint_sudo",
      sudo: { command: "systemctl restart caddy", host: "Dev PC", purpose: "Reload the proxy" },
    }),
    CREW_PANE,
  );
  U.hasText(
    sudo.card,
    "Implement needs sudo: systemctl restart caddy",
    "on Dev PC",
    "Captain never sees the password",
  );
  // A name bb has: it lacks lucide's `ShieldCheck`, and would draw the fallback.
  const go = U.btn(sudo.slot, "Go to sudo request");
  expect(go.querySelector('[data-icon="SecurityCheck"]')).not.toBeNull();
  U.clickBtn(sudo.slot, "Go to sudo request");
  await U.waitFocused(sudoForm.input);
});

test("Open thread focuses its approval form by pane and by place among several", async () => {
  const [elsewhere, target] = [
    pendingForm(pane("pane-1"), "approval-banner"),
    pendingForm(pane("pane-2"), "approval-banner"),
  ];
  const split = await blockedCard(
    crewRow({ key: "blocked:pint_ok", title: "approval: command", interactionKind: "approval" }),
    {
      layout: {
        panes: [
          { paneId: "pane-1", threadId: "thr_other", isFocused: false },
          { paneId: "pane-2", threadId: "thr_crew", isFocused: true },
        ],
      },
    },
  );
  U.clickBtn(split.slot, "Open thread");
  await U.waitFocused(target.input);
  expect(U.expanded(elsewhere.toggle)).toBe("false");
  resetForms();

  const composer = pane("pane-2");
  const [first, second] = [
    pendingForm(composer, "approval-banner"),
    pendingForm(composer, "approval-banner"),
  ];
  const indexed = await blockedCard(
    crewRow({
      key: "blocked:pint_ok1",
      title: "approval: command 1",
      interactionKind: "approval",
      formIndex: 1,
    }),
    CREW_PANE,
  );
  U.clickBtn(indexed.slot, "Open thread");
  await U.waitFocused(second.input);
  expect(U.expanded(first.toggle)).toBe("false");
});

test("a headless browser session shows its live frame, opens split, and collapses cleanly without connection status", async () => {
  const { sdk } = browserSdk(
    () => [listed("local")],
    {},
    () => frameReply(3, NOW + 60_000),
  );
  const { slot } = render({ asks: [localAsk()] }, { sdk });
  const image = await slot.findByRole("img", { name: "Live view of Log in — Expo" });
  expect(image.getAttribute("src")).toBe("data:image/jpeg;base64,AAAA");
  U.hasText(slot.getByRole("figure"), "Live");
  const open = await U.findBtn(slot, "Open browser");
  expect(open.className).toContain("bg-(--foreground)");
  fireEvent.click(open);
  await waitFor(() => expectSplit(slot));
  U.clickBtn(slot, "Log in — Expo");
  expect(slot.queryByRole("img")).toBeNull();
  U.noText(slot.getByRole("figure"), /Live|Connecting|Reconnecting/u);
  expect(U.btn(slot, /Show live view/u)).toBeTruthy();
});

test("a preview that keeps failing stops after five reads, exposes press states, and offers Retry", async () => {
  let reads = 0;
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { sdk } = browserSdk(
    () => [listed("local")],
    {},
    () => {
      reads += 1;
      throw new Error("down");
    },
  );
  const { slot } = await renderCard({ asks: [localAsk()] }, { sdk });
  for (let step = 0; step < 6; step += 1) await U.tick(20_000);
  expect(reads).toBe(5);
  U.hasText(slot.getByRole("figure"), "Preview unavailable");
  const tokens = `${surface.bannerHover} hover:text-foreground active:text-foreground active:opacity-75 active:duration-0 motion-reduce:transition-none`;
  for (const control of [U.btn(slot, /Headless browser/u), U.btn(slot, "Retry")]) {
    U.tokens(control, tokens);
    expect(control.className).not.toContain("animate-pulse");
  }
  U.clickBtn(slot, "Retry");
  await U.tick(100);
  expect(reads).toBe(6);
});

test("an ended session says so, drops Open browser, and asks its crew to reopen", async () => {
  const { sdk } = browserSdk(() => [listed("local", "closed")]);
  const { slot, card, of } = await renderCard(
    { notes: [blockerNote({ browser: browserRef() })] },
    { sdk },
  );
  await waitFor(() => U.hasText(card, "The browser session ended"));
  // Said once, under the item: no preview, no live-view toggle, no pulsing box.
  expect(card.textContent?.match(/session ended/gu)).toHaveLength(1);
  expect(slot.queryByRole("figure")).toBeNull();
  U.noBtns(slot, "Open browser", /live view/u);
  U.clickBtn(slot, "Ask crew to reopen");
  await U.rpcInputs(of, "reopenBrowser", [
    { captainId: CAPTAIN, threadId: "thr_crew", sessionId: SESSION },
  ]);
  // The outcome is a note, not an error, and the button says it was done.
  const sent = await slot.findByText("Asked the crew thread to open a new browser session.");
  expect(sent.closest("[data-slot=alert]")?.getAttribute("data-variant")).toBe("default");
  expect(U.btn(slot, "Asked crew to reopen").disabled).toBe(true);
  U.clickBtn(slot, "Asked crew to reopen");
  expect(of("reopenBrowser")).toHaveLength(1);
});

test("a desktop session reveals its one tab, or opens split and reports if it just ended", async () => {
  let state: "ready" | "closed" = "ready";
  const { sdk, revealTab } = desktopSdk(() => [listed("desktop", state)]);
  const note = await renderCard(
    { notes: [blockerNote({ browser: browserRef("desktop") })] },
    { sdk },
  );
  expect(note.slot.queryByRole("figure")).toBeNull();
  U.clickBtn(note.slot, "Open browser");
  await waitFor(() =>
    expect(revealTab).toHaveBeenCalledWith({
      hostId: "host_dev",
      instanceId: "inst_1",
      generation: "g1",
      threadId: "thr_crew",
      tabId: "tab_session_0",
    }),
  );
  expectSplit(note.slot);
  revealTab.mockClear();
  cleanup();

  const { slot, card } = await deskCard(sdk);
  const open = await U.findBtn(slot, "Open browser");
  state = "closed";
  fireEvent.click(open);
  expectSplit(slot);
  await waitFor(() => U.hasText(card, "its browser session has ended"));
  expect(revealTab).not.toHaveBeenCalled();
  expect(await U.findBtn(slot, "Ask crew to reopen")).toBeTruthy();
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
  async (_name, items, sessions, controlled) => {
    const { sdk, revealTab } = desktopSdk(sessions, controlled);
    const { slot, card } = await renderCard(items, { sdk });
    U.clickBtn(slot, "Open browser");
    await waitFor(() => U.hasText(card, "could not be tied to this session"));
    expect(revealTab).not.toHaveBeenCalled();
  },
);

test("task-linked and blocked-crew browser sessions offer Open browser", async () => {
  const sdk = browserSdk(() => [listed("desktop")]).sdk;
  const askView = await renderCard(
    {
      asks: [{ ...plainAccess, task: "PLUG-19" } as QueueItem],
      sessions: [{ task: "PLUG-19", browser: browserRef("desktop") }],
    },
    { sdk },
  );
  expect(await U.findBtn(askView.slot, "Open browser")).toBeTruthy();
  cleanup();

  const row = crewRow({
    key: "blocked:pint_q",
    title: "question: which account?",
    interactionKind: "user_question",
    browser: browserRef("desktop"),
  });
  expect(U.answerNames((await renderCard({ crew: [row] }, { sdk })).card)).toEqual([
    "Open browser",
    "Open thread",
    "Remind me later",
    "Dismiss",
  ]);
});

test("a closed row's own button goes straight to the waiting form, not to a browser held open too", async () => {
  const form = mountSecret(pane("pane-2"));
  const secret = secretRow("thr_crew", "Implement", { browser: browserRef("desktop") });
  const { sdk, revealTab } = desktopSdk(() => [listed("desktop")]);
  const { slot, card } = await renderCard(
    { crew: [secret, crewRow({ key: "blocked:pint_ok", interactionKind: "approval" })] },
    { sdk, ...CREW_PANE },
  );
  expect(U.openKey()).toBeNull();
  U.hasText(U.row(secret.key), "2 secrets");
  U.hasText(U.row("blocked:pint_ok"), "Approval");
  U.clickBtn(card, /^Go to secret form: Implement needs secrets/u);
  expectSplit(slot);
  await U.waitFocused(form.input);
  expect(U.openKey()).toBeNull();
  expect(revealTab).not.toHaveBeenCalled();
});

test("Open browser waits for one recheck at a time, showing it is opening", async () => {
  const gate = A.deferred();
  let lists = 0;
  const sdk = {
    plugins: {
      callRpc: async (args: { outputSchema: { parse: (v: unknown) => unknown } }) => {
        if (++lists > 1) await gate.promise;
        return args.outputSchema.parse([listed("desktop")]);
      },
    },
    experimental_desktopBrowsers: { ...desktopTabs(1), revealTab: async () => ({ ok: true }) },
  };
  const { slot } = render({ asks: [localAsk("desktop")] }, { sdk });
  const open = await U.findBtn(slot, "Open browser");
  // Two clicks before the button can re-render as disabled.
  act(() => (open.click(), open.click()));
  expect((await U.findBtn(slot, "Opening browser…")).disabled).toBe(true);
  expect(lists).toBe(2);
  await act(async () => gate.resolve());
  expect(await U.findBtn(slot, "Open browser")).toBeTruthy();
  expect(slot.inspection.navigateCalls).toHaveLength(1);
});

test.each([
  [
    "a session read that fails is not taken for an ended session",
    {
      plugins: {
        callRpc: async () => Promise.reject(new Error("browser-automation is reloading")),
      },
    },
    false,
  ],
  [
    "a session still ready but past its lease counts as ended on the client",
    browserSdk(() => [{ ...listed("desktop"), expiresAt: Date.now() - 1 }]).sdk,
    true,
  ],
] as const)("%s", async (_name, sdk, ended) => {
  const { slot, card } = await deskCard(sdk);
  if (ended) {
    await waitFor(() => U.hasText(card, "The browser session ended"));
    U.noBtns(slot, "Open browser");
  } else {
    expect(await U.findBtn(slot, "Open browser")).toBeTruthy();
    await U.settle(50);
    U.noText(card, "session ended");
    U.noBtns(slot, "Ask crew to reopen");
  }
});

test("the preview throttles at 400 ms, backs off on error, and ends on lease expiry", async () => {
  const ok = renderPreview(undefined, true);
  await U.tick(50);
  U.hasText(ok.slot.getByRole("figure"), "Live");
  const before = ok.reads.length;
  await U.tick(2_000);
  expect(ok.reads.length - before).toBeGreaterThanOrEqual(4);
  expect(ok.reads.length - before).toBeLessThanOrEqual(5);
  cleanup();

  const fail = renderPreview(() => {
    throw new Error("down");
  }, true);
  await U.tick(50);
  expect(fail.reads).toHaveLength(1);
  U.hasText(fail.slot.getByRole("figure"), "Reconnecting…");
  for (const [ms, expected] of [
    [1_900, 1],
    [200, 2],
    [3_800, 2],
    [300, 3],
  ] as const) {
    await U.tick(ms);
    expect(fail.reads).toHaveLength(expected);
  }
  cleanup();

  const expired = renderPreview(() => frameReply(1, Date.now() - 1), true);
  await U.tick(50);
  expect(expired.slot.queryByRole("figure")).toBeNull();
  U.noBtns(expired.slot, "Open browser");
  expect(U.btn(expired.slot, "Ask crew to reopen")).toBeTruthy();
});

test("a hidden page reads no frames, and leaving aborts the read in flight", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const { slot, reads } = renderPreview();
  await slot.findByRole("figure");
  await U.settle(100);
  expect(reads).toHaveLength(0);
  visibility.mockReturnValue("visible");
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  await waitFor(() => expect(reads.length).toBeGreaterThan(0));
  const last = reads.at(-1)!;
  cleanup();
  expect(last.aborted).toBe(true);
});

test("the preview collapses when the banner turns compact, until the user picks", async () => {
  let phone = false;
  const mm = A.mockMatchMedia((media) => media.includes("639px") && phone);
  try {
    const { slot } = renderPreview();
    await slot.findByRole("img");
    phone = true;
    mm.fire();
    expect(slot.queryByRole("img")).toBeNull();
    U.clickBtn(slot, /Show live view/u);
    expect(await slot.findByRole("img")).toBeTruthy();
    phone = false;
    mm.fire();
    expect(slot.getByRole("img")).toBeTruthy();
  } finally {
    mm.restore();
  }
});

test("the open row survives the pane remounting when a split opens", async () => {
  const asks = [
    plainAccess as QueueItem,
    { ...plainAccess, key: "ask:a8", id: "a8", text: "Second ask" } as QueueItem,
  ];
  await renderCard({ asks });
  expect(U.openKey()).toBeNull();
  U.toggleRow("ask:a8");
  cleanup();
  await renderCard({ asks });
  expect(U.openKey()).toBe("ask:a8");
});

test.each([
  ["a secret row never takes another plugin's look-alike secret form", false],
  ["the wait for a form stops once no banner is mounted", true],
] as const)("%s", async (_name, unmountBeforeMount) => {
  const composer = pane("pane-2");
  const form = unmountBeforeMount ? null : mountSecret(composer, "evil-secrets/secret-request");
  U.clickBtn(
    (await blockedCard(secretRow("thr_crew", "Implement"), CREW_PANE)).slot,
    "Go to secret form",
  );
  if (unmountBeforeMount) cleanup();
  const target = form ?? mountSecret(composer);
  await U.settle(300);
  expect(document.activeElement).not.toBe(target.input);
  if (!unmountBeforeMount) expect(U.expanded(target.toggle)).toBe("false");
});

test("a plan approval targets bb's plan review, not its command approval", () => {
  const base = { secret: null, sudo: null, interactionKind: "approval" } as const;
  expect(formSelector({ ...base, plan: "1. Do it." })).toBe('[data-testid="plan-review-banner"]');
  expect(formSelector({ ...base, plan: null })).toBe('[data-testid="approval-banner"]');
});

test("banner joins by UUID even when identifiers collide or change, keeping legacy key fallback separate", () => {
  const [a, b, task] = [
    "00000000-0000-4000-8000-000000000003",
    "00000000-0000-4000-8000-000000000042",
    "BBP-3",
  ];
  const ask = A.makeAsk({ askKind: "access", task, issueId: a });
  const note = A.makeNote({ noteKind: "blocker", task, issueId: b });
  const [first, second, legacy] = ["thr_a", "thr_b", "thr_legacy"].map((threadId) =>
    Object.assign(browserRef(), { threadId }),
  );
  for (const current of [task, "NEW-3"]) {
    expect(
      withTaskSessions(
        [ask, note, A.makeAsk({ askKind: "access", task })],
        [
          { task: current, issueId: a, browser: first! },
          { task, issueId: b, browser: second! },
          { task, browser: legacy! },
        ],
      ),
    ).toMatchObject([
      { task, browser: first },
      { task, browser: second },
      { task, browser: legacy },
    ]);
  }
  expect(withTaskSessions([ask], [{ task, issueId: b, browser: second! }])).toEqual([ask]);
});

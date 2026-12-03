/**
 * The direct actions a banner item carries for a manual step: open its link,
 * open the browser-automation session the user acts in, or go to a pending
 * form (a secret request, a sudo approval). Each is the item's primary button;
 * none of them answers an ask.
 */
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { surface } from "@bb-plugins/ui/surface";
import {
  experimental_useRpcMutation as useRpcMutation,
  useBbNavigate,
  useRealtimeConnectionState,
  useSdk,
  useSidebarSplitLayout,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { z } from "zod";
import { cn } from "@bb-plugins/ui/utils";
import { TAP, TEXT_ACTION_PRESS } from "./banner-tokens.ts";
import {
  BROWSER_PLUGIN_ID,
  browserSessionListSchema,
  checkLinkUrl,
  sessionIsOpen,
  type BrowserSession,
  type BrowserSessionRef,
  type ItemLink,
} from "../contract/link.ts";
import type { BlockedItem, QueueItem, SecretRequestRef } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";

type Navigate = ReturnType<typeof useBbNavigate>;
type Sdk = ReturnType<typeof useSdk>;
type SplitLayout = ReturnType<typeof useSidebarSplitLayout>;

/** A direct action: it opens something, so it takes `O` rather than a number key. */
export type DirectAction = {
  label: string;
  run: () => void;
  primary: boolean;
  direct: true;
  /** The host a link opens, shown on its button so the destination is never hidden. */
  host?: string;
  /** `ExternalLink`, `Globe`, `Lock`… */
  icon: string;
  tooltip: string;
  /** Shown but not clickable, such as while it runs or once it has been done. */
  disabled?: boolean;
};

/**
 * Open a link in the default browser, in a new tab with no opener; with
 * `bbBrowser`, bb opens it per the user's link preference instead (its Browser
 * only when bb opens links there). Checked again here, so nothing but an
 * allowed `https:` or loopback `http:` URL ever opens. Returns whether it opened.
 */
export function openLink(link: ItemLink, navigate: Pick<Navigate, "openUrl">): boolean {
  const check = checkLinkUrl(link.url);
  if (!check.ok) return false;
  if (link.bbBrowser && navigate.openUrl(check.url)) return true;
  window.open(check.url, "_blank", "noopener,noreferrer");
  return true;
}

/** The plugin renderers whose forms take secret values or a sudo password, matched exactly. */
const SECRET_RENDERERS = ["scott-secrets/secret-request", "secrets/secret-request"] as const;
const SUDO_RENDERERS = ["scott-secrets/sudo-request", "secrets/sudo-request"] as const;
const requestKinds = (kinds: readonly string[]) =>
  kinds
    .map((kind) => `[data-testid="plugin-request-banner"][data-request-kind="${kind}"]`)
    .join(", ");

/** bb's pending-form surfaces in a thread's composer, by the interaction they show. */
const FORM_SELECTORS = {
  secret: requestKinds(SECRET_RENDERERS),
  sudo: requestKinds(SUDO_RENDERERS),
  approval: '[data-testid="approval-banner"]',
  question: '[data-testid="user-question-banner"]',
  plan: '[data-testid="plan-review-banner"]',
  plugin: '[data-testid="plugin-request-banner"]',
} as const;
/** Each pending interaction's outermost form, one per interaction, in bb's order. */
const FORM_ROOTS = [
  FORM_SELECTORS.approval,
  FORM_SELECTORS.question,
  FORM_SELECTORS.plan,
  FORM_SELECTORS.plugin,
].join(", ");

/** The selector for the form a blocked row's interaction shows. */
export function formSelector(
  item: Pick<BlockedItem, "secret" | "sudo" | "plan" | "interactionKind">,
) {
  if (item.secret) return FORM_SELECTORS.secret;
  if (item.sudo) return FORM_SELECTORS.sudo;
  // A plan-mode request is an `approval` interaction that bb shows as its plan review.
  if (item.plan) return FORM_SELECTORS.plan;
  const kind = item.interactionKind.toLowerCase();
  if (kind.includes("approval")) return FORM_SELECTORS.approval;
  if (kind.includes("question")) return FORM_SELECTORS.question;
  if (kind.includes("plan")) return FORM_SELECTORS.plan;
  if (kind === "plugin" || kind === "form") return FORM_SELECTORS.plugin;
  return FORM_ROOTS;
}

/** Which of a composer's forms a row's interaction shows: its kind, and its place among them. */
export type FormTarget = { selector: string; index?: number | undefined };

/**
 * The row's own form in a composer: the form at the row's place among the
 * thread's pending forms when it is of the row's kind, else the only form of
 * that kind. Null when neither holds, so another interaction's form is never
 * taken for this one.
 */
function findPendingForm(composer: Element, target: FormTarget): HTMLElement | null {
  const forms = [...composer.querySelectorAll<HTMLElement>(FORM_ROOTS)].filter(
    (each) => each.parentElement?.closest(FORM_ROOTS) == null,
  );
  const placed = target.index === undefined ? undefined : forms[target.index];
  if (placed?.matches(target.selector)) return placed;
  const matching = forms.filter((each) => each.matches(target.selector));
  return matching.length === 1 ? (matching[0] ?? null) : null;
}

/**
 * Scroll to and focus a pending form inside one composer. A DOM hack: no SDK
 * API focuses a pending interaction. It finds the row's form by bb's
 * `data-testid` and exact `data-request-kind`, at the row's place among the
 * composer's forms; opens it through its own `aria-expanded` header toggle
 * when collapsed (bb keeps a collapsed form's inputs in the DOM, hidden); and
 * focuses its first field, or its header when it has none. It clicks and
 * focuses only, on the user's click; it never reads a value. False when the
 * composer holds no such form.
 */
export function focusPendingForm(composer: Element, target: FormTarget): boolean {
  const form = findPendingForm(composer, target);
  if (form === null) return false;
  const toggle = form.querySelector<HTMLElement>("button[aria-expanded]");
  if (toggle?.getAttribute("aria-expanded") === "false") toggle.click();
  requestAnimationFrame(() => {
    const field = [
      ...form.querySelectorAll<HTMLElement>("input:not([type=hidden]), textarea"),
    ].find((each) => typeof each.checkVisibility !== "function" || each.checkVisibility());
    const target = field ?? toggle ?? form;
    target.scrollIntoView({ block: "nearest" });
    target.focus({ preventScroll: true });
  });
  return true;
}

/**
 * The banner's own thread's composer, which holds the Captain's own pending
 * forms. Null when the banner is not inside one: the caller then opens the
 * thread instead, rather than looking anywhere else on the page.
 */
function ownComposer(root: HTMLElement | null): Element | null {
  return root?.closest("[data-app-composer]") ?? null;
}

/** How long to look for a thread's form after asking bb to show the thread. */
const FORM_WAIT_MS = 3_000;
const FORM_POLL_MS = 100;

/**
 * The composer of the pane that shows `threadId`: found through the split
 * layout bb reports, or, with no split, the page's only thread when the URL
 * names it. Never another thread's pane.
 */
function threadComposer(threadId: string, layout: SplitLayout): Element | null {
  const pane = layout?.panes.find((each) => each.threadId === threadId);
  if (pane !== undefined) {
    const root = [...document.querySelectorAll("[data-split-pane-id]")].find(
      (each) => each.getAttribute("data-split-pane-id") === pane.paneId,
    );
    return root?.querySelector("[data-app-composer]") ?? null;
  }
  if (layout !== null || !window.location.pathname.endsWith(`/threads/${threadId}`)) return null;
  const composers = document.querySelectorAll("[data-app-composer]");
  return composers.length === 1 ? (composers[0] ?? null) : null;
}

/** The one pending wait for a form to render; a newer jump replaces it. */
let formPoll: number | undefined;
/** Banners mounted in this window; the wait stops once none is left to own it. */
let mountedBanners = 0;

/** Stop waiting for a form, so a stale jump cannot take focus later. */
export function stopFormPoll(): void {
  window.clearTimeout(formPoll);
  formPoll = undefined;
}

/**
 * Keep a form wait alive while a banner is mounted. Opening a split remounts
 * the Captain's pane, so the wait outlives one banner and stops only when no
 * banner is mounted at its next look.
 */
export function useFormPollOwner(): void {
  useEffect(() => {
    mountedBanners += 1;
    return () => {
      mountedBanners -= 1;
    };
  }, []);
}

/**
 * Open a thread beside the Captain (bb focuses the pane when the thread is
 * already open there) and focus its pending form once the pane renders it.
 * Gives up quietly after a few seconds, or once no banner is mounted: the
 * thread is open either way.
 */
export function openThreadForm(
  threadId: string,
  target: FormTarget,
  navigate: Pick<Navigate, "toThread">,
  layout: () => SplitLayout,
): void {
  stopFormPoll();
  navigate.toThread(threadId, { split: true });
  let waited = 0;
  const look = () => {
    formPoll = undefined;
    if (mountedBanners === 0) return;
    const composer = threadComposer(threadId, layout());
    if (composer !== null && focusPendingForm(composer, target)) return;
    waited += FORM_POLL_MS;
    if (waited < FORM_WAIT_MS) formPoll = window.setTimeout(look, FORM_POLL_MS);
  };
  formPoll = window.setTimeout(look, FORM_POLL_MS);
}

/** The window's split layout as bb last reported it: one per window, read after a navigation. */
let latestLayout: SplitLayout = null;

/**
 * A reader of the split layout that sees updates made after it was handed
 * out, as `openThreadForm` needs once its pane opens.
 */
export function useSplitLayoutReader(): () => SplitLayout {
  const layout = useSidebarSplitLayout();
  useEffect(() => {
    latestLayout = layout;
  }, [layout]);
  return readLatestLayout;
}

function readLatestLayout(): SplitLayout {
  return latestLayout;
}

/**
 * What this window learned about a session between the banner's reads: that
 * it ended (the preview or a recheck saw it), that the user asked its crew to
 * reopen it, and that an Open browser click is still in flight. Shared, so
 * the preview and the buttons agree at once, and kept across a pane remount.
 */
export type SessionNote = {
  ended?: boolean;
  reopen?: "pending" | "sent";
  opening?: boolean;
};
const NO_NOTE: SessionNote = {};
const sessionNotes = new Map<string, SessionNote>();
const noteListeners = new Set<() => void>();

function noteSession(sessionId: string, patch: SessionNote): void {
  sessionNotes.set(sessionId, { ...sessionNotes.get(sessionId), ...patch });
  for (const listener of noteListeners) listener();
}

function subscribeNotes(listener: () => void): () => void {
  noteListeners.add(listener);
  return () => noteListeners.delete(listener);
}

/** Forget every session note; for tests. */
export function clearSessionNotes(): void {
  sessionNotes.clear();
  for (const listener of noteListeners) listener();
}

export function useSessionNote(sessionId: string | null): SessionNote {
  return useSyncExternalStore(subscribeNotes, () =>
    sessionId === null ? NO_NOTE : (sessionNotes.get(sessionId) ?? NO_NOTE),
  );
}

/** A session as the banner last read it: open, ended, or not yet known (or unreadable). */
export type SessionState = "checking" | "open" | "ended" | "unknown";

/** A read of a session: its state, and the thread's sessions it was judged from (null on failure). */
export type SessionRead = { state: SessionState; sessions: BrowserSession[] | null };

const SESSION_READ_MS = 5_000;
const SESSION_RECHECK_MS = 60_000;

/**
 * A signal that aborts when `outer` does or `ms` pass (`AbortSignal.any` is
 * missing on some clients), and its disposer, which unhooks it from `outer`.
 */
function boundedSignal(ms: number, outer?: AbortSignal): { signal: AbortSignal; done: () => void } {
  const bounded = new AbortController();
  const abort = () => bounded.abort();
  const timer = window.setTimeout(abort, ms);
  if (outer?.aborted) bounded.abort();
  outer?.addEventListener("abort", abort, { once: true });
  return {
    signal: bounded.signal,
    done: () => {
      window.clearTimeout(timer);
      outer?.removeEventListener("abort", abort);
    },
  };
}

async function readSession(
  sdk: Sdk,
  ref: Pick<BrowserSessionRef, "sessionId" | "threadId">,
  signal?: AbortSignal,
): Promise<SessionRead> {
  const bounded = boundedSignal(SESSION_READ_MS, signal);
  try {
    const listed = await sdk.plugins.callRpc({
      pluginId: BROWSER_PLUGIN_ID,
      method: "list",
      input: { threadId: ref.threadId },
      outputSchema: browserSessionListSchema,
      signal: bounded.signal,
    });
    const sessions = listed.filter((each) => each.threadId === ref.threadId);
    const found = sessions.find((each) => each.id === ref.sessionId);
    const open = found !== undefined && sessionIsOpen(found, Date.now());
    if (!open) noteSession(ref.sessionId, { ended: true });
    return { state: open ? "open" : "ended", sessions };
  } catch {
    // A failed read is no proof the session ended: keep its button.
    return { state: "unknown", sessions: null };
  } finally {
    bounded.done();
  }
}

function subscribeVisibility(onChange: () => void): () => void {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

/** Whether this page is visible; reads pause while it is hidden. */
export function usePageVisible(): boolean {
  return useSyncExternalStore(subscribeVisibility, () => document.visibilityState !== "hidden");
}

/**
 * Whether the item's browser session can still be acted in: read from
 * browser-automation when the item shows, again every minute while the page
 * is visible and connected, and by `recheck` just before the button acts.
 * Any read in this window that finds it ended ends it here at once.
 */
export function useSessionState(ref: BrowserSessionRef | null): {
  state: SessionState;
  note: SessionNote;
  recheck: (signal?: AbortSignal) => Promise<SessionRead>;
} {
  const sdk = useSdk();
  const visible = usePageVisible();
  const connected = useRealtimeConnectionState() === "connected";
  const [read, setRead] = useState<{ id: string; state: SessionState } | null>(null);
  const sessionId = ref?.sessionId ?? null;
  const threadId = ref?.threadId ?? null;
  const note = useSessionNote(sessionId);
  const keep = useCallback((id: string, state: SessionState) => {
    setRead((current) => (current?.id === id && current.state === state ? current : { id, state }));
  }, []);
  const recheck = useCallback(
    async (signal?: AbortSignal): Promise<SessionRead> => {
      if (sessionId === null || threadId === null) return { state: "unknown", sessions: null };
      const result = await readSession(sdk, { sessionId, threadId }, signal);
      keep(sessionId, result.state);
      return result;
    },
    [sdk, sessionId, threadId, keep],
  );
  useEffect(() => {
    if (sessionId === null || threadId === null || !visible || !connected) return;
    const stop = new AbortController();
    const poll = async () => {
      const result = await readSession(sdk, { sessionId, threadId }, stop.signal);
      if (!stop.signal.aborted) keep(sessionId, result.state);
    };
    void poll();
    const timer = window.setInterval(() => void poll(), SESSION_RECHECK_MS);
    return () => {
      stop.abort();
      window.clearInterval(timer);
    };
  }, [sdk, sessionId, threadId, visible, connected, keep]);
  const known = sessionId !== null && read?.id === sessionId ? read.state : "checking";
  return { state: note.ended ? "ended" : known, note, recheck };
}

/** The label browser-automation leases its desktop tabs under. */
const AUTOMATION_CONTROLLER = "Browser Automation";

/**
 * Select a desktop session's bb Browser tab, but only a tab tied to this
 * session: the thread's listed sessions hold this one open desktop session,
 * and exactly one tab is under browser-automation's control. False when the
 * tab could not be tied. The SDK's tab calls take no signal, so `signal` is
 * checked between them.
 */
async function revealDesktopTab(
  ref: BrowserSessionRef,
  sdk: Sdk,
  sessions: readonly BrowserSession[],
  signal: AbortSignal,
): Promise<boolean> {
  const now = Date.now();
  const open = sessions.filter(
    (each) =>
      each.threadId === ref.threadId && each.backend === "desktop" && sessionIsOpen(each, now),
  );
  if (open.length !== 1 || open[0]?.id !== ref.sessionId) return false;
  const browsers = sdk.experimental_desktopBrowsers;
  const { instances } = await browsers.listInstances({ hostId: ref.hostId });
  const controlled: { scope: Parameters<typeof browsers.listTabs>[0]; tabId: string }[] = [];
  for (const instance of instances) {
    signal.throwIfAborted();
    const scope = {
      hostId: ref.hostId,
      instanceId: instance.instanceId,
      generation: instance.generation,
      threadId: ref.threadId,
    };
    const { tabs } = await browsers.listTabs(scope);
    for (const tab of tabs) {
      if (tab.control?.controllerLabel === AUTOMATION_CONTROLLER) {
        controlled.push({ scope, tabId: tab.tabId });
      }
    }
  }
  const [only, ...others] = controlled;
  if (only === undefined || others.length > 0) return false;
  signal.throwIfAborted();
  await browsers.revealTab({ ...only.scope, tabId: only.tabId });
  return true;
}

/** The line a secret request's row shows: who asks, and for which variables. */
export function secretTitle(who: string, secret: SecretRequestRef): string {
  return `${who} needs secrets: ${secret.names.join(", ")}`;
}

/** The context the direct actions read: navigation, the SDK, and where the banner sits. */
export type DirectContext = {
  navigate: Navigate;
  sdk: Sdk;
  captainId?: string;
  root?: HTMLElement | null;
  /** The split layout as bb last reported it, for finding a thread's pane. */
  layout?: () => SplitLayout;
  /** The item's browser session as last read; `checking` until the first read. */
  session?: {
    state: SessionState;
    note: SessionNote;
    recheck: (signal?: AbortSignal) => Promise<SessionRead>;
  };
  /** Ask the session's crew to reopen it; absent when no one can. */
  reopen?: () => void;
  /** Say something about the action's outcome under the item. */
  tell?: (message: string) => void;
};

const noLayout = () => null;

/** Where a blocked row's form is found: its kind, and its place among the thread's forms. */
export function formTarget(item: BlockedItem): FormTarget {
  return { selector: formSelector(item), index: item.formIndex };
}

/**
 * The jump to a pending secret or sudo form: focus it under this banner when
 * it is the Captain's own, else open its thread beside this one and focus it
 * there.
 */
function formAction(item: BlockedItem, ctx: DirectContext): DirectAction | null {
  const kind = item.secret ? "secret" : item.sudo ? "sudo" : null;
  if (kind === null) return null;
  const own = ctx.captainId !== undefined && item.threadId === ctx.captainId;
  const target = formTarget(item);
  const label = kind === "secret" ? "Go to secret form" : "Go to sudo request";
  return {
    label,
    primary: true,
    direct: true,
    icon: kind === "secret" ? "Lock" : "ShieldCheck",
    tooltip: own
      ? `Focus the secure form under this banner (O)`
      : `Open the thread's secure form beside this one (O)`,
    run: () => {
      const composer = own ? ownComposer(ctx.root ?? null) : null;
      if (composer !== null && focusPendingForm(composer, target)) return;
      openThreadForm(item.threadId, target, ctx.navigate, ctx.layout ?? noLayout);
    },
  };
}

function linkAction(link: ItemLink, ctx: DirectContext): DirectAction | null {
  const check = checkLinkUrl(link.url);
  if (!check.ok) return null;
  const where = link.bbBrowser ? " through bb" : "";
  return {
    label: link.label,
    primary: true,
    direct: true,
    host: check.host,
    icon: link.bbBrowser ? "Globe" : "ExternalLink",
    tooltip: `Opens ${check.host}${where} (O)`,
    run: () => void openLink(link, ctx.navigate),
  };
}

const UNTIED_TAB =
  "Opened the crew thread beside this one. Its Browser tab could not be tied to this session; pick it in the thread's Browser panel.";
const ENDED_ON_OPEN = "Opened the thread beside this one, but its browser session has ended.";

/**
 * Open a browser session where the user can act in it: its thread opens in a
 * split beside the Captain at once. A recheck of the session then gates only
 * the desktop tab's reveal, using the sessions it listed. One click at a time
 * per session.
 */
async function openBrowser(browser: BrowserSessionRef, ctx: DirectContext): Promise<void> {
  if (sessionNotes.get(browser.sessionId)?.opening) return;
  noteSession(browser.sessionId, { opening: true });
  ctx.navigate.toThread(browser.threadId, { split: true });
  try {
    const signal = AbortSignal.timeout(SESSION_READ_MS * 2);
    const read = (await ctx.session?.recheck(signal)) ?? { state: "unknown", sessions: null };
    if (read.state === "ended") {
      ctx.tell?.(ENDED_ON_OPEN);
      return;
    }
    if (browser.backend !== "desktop") return;
    const tied =
      read.sessions !== null &&
      (await revealDesktopTab(browser, ctx.sdk, read.sessions, signal).catch(() => false));
    if (!tied) ctx.tell?.(UNTIED_TAB);
  } finally {
    noteSession(browser.sessionId, { opening: false });
  }
}

function browserAction(
  browser: BrowserSessionRef,
  primary: boolean,
  ctx: DirectContext,
): DirectAction | null {
  const state = ctx.session?.state ?? "unknown";
  const note = ctx.session?.note ?? NO_NOTE;
  if (state === "ended") {
    if (ctx.reopen === undefined) return null;
    const asked = note.reopen !== undefined;
    return {
      label: note.reopen === "sent" ? "Asked crew to reopen" : "Ask crew to reopen",
      primary,
      direct: true,
      disabled: asked,
      icon: "RotateCcw",
      tooltip: asked
        ? "Its crew thread was asked to open a new session"
        : "The browser session ended: ask its crew thread to open a new one (O)",
      run: ctx.reopen,
    };
  }
  return {
    label: note.opening ? "Opening browser…" : "Open browser",
    primary,
    direct: true,
    disabled: note.opening === true,
    icon: "AppWindow",
    tooltip:
      browser.backend === "desktop"
        ? "Open the crew thread beside this one, on its Browser tab (O)"
        : "Open the thread running this browser beside this one (O)",
    run: () => void openBrowser(browser, ctx),
  };
}

/** The browser session an item offers: its own, or one its crew's thread holds. */
export function itemBrowser(item: QueueItem | undefined): BrowserSessionRef | null {
  if (item === undefined) return null;
  if (item.kind === "ask" || item.kind === "note" || item.kind === "blocked") {
    return item.browser ?? null;
  }
  return null;
}

/**
 * The item's direct actions, primary first: its link, then its browser
 * session; or the jump to a pending secret or sudo form. Empty for any other
 * item, which keeps its buttons exactly as before.
 */
export function directActions(item: QueueItem, ctx: DirectContext): DirectAction[] {
  const actions: DirectAction[] = [];
  const push = (action: DirectAction | null) => {
    if (action !== null) actions.push(action);
  };
  if (item.kind === "blocked") push(formAction(item, ctx));
  if (item.kind === "ask" || item.kind === "note") {
    if (item.link != null) push(linkAction(item.link, ctx));
  }
  const browser = itemBrowser(item);
  if (browser !== null) push(browserAction(browser, actions.length === 0, ctx));
  return actions;
}

/**
 * The ask-crew-to-reopen call for an item's ended session, once per session
 * in this window: the button says so and stays disabled once asked.
 */
export function useReopen(
  captainId: string,
  browser: BrowserSessionRef | null,
  tell: (message: string) => void,
  fail: (message: string) => void,
): (() => void) | undefined {
  const mutation = useRpcMutation({ contract: captainContract, method: "reopenBrowser" });
  if (browser === null || browser.threadId === captainId) return undefined;
  return () => {
    if (sessionNotes.get(browser.sessionId)?.reopen !== undefined) return;
    noteSession(browser.sessionId, { reopen: "pending" });
    void (async () => {
      try {
        await mutation.mutate({
          captainId,
          threadId: browser.threadId,
          sessionId: browser.sessionId,
        });
        noteSession(browser.sessionId, { reopen: "sent" });
        tell("Asked the crew thread to open a new browser session.");
      } catch (error) {
        noteSession(browser.sessionId, { reopen: undefined });
        fail((error as Error).message);
      }
    })();
  };
}

const frameSchema = z.object({
  session: z.looseObject({ state: z.string(), backend: z.string(), expiresAt: z.number() }),
  frame: z
    .looseObject({
      sequence: z.number(),
      mimeType: z.literal("image/jpeg"),
      data: z.string(),
      width: z.number(),
      height: z.number(),
      url: z.string(),
      title: z.string(),
    })
    .nullable(),
});
type Frame = NonNullable<z.infer<typeof frameSchema>["frame"]>;
type PreviewStatus = "connecting" | "live" | "reconnecting" | "unavailable";

/** As browser-automation's own preview: at most 2.5 reads a second, backoff, and a cap. */
export const PREVIEW_MIN_INTERVAL_MS = 400;
export const PREVIEW_MAX_BACKOFF_MS = 15_000;
export const PREVIEW_MAX_FAILURES = 5;

/**
 * A headless session's frames, read from browser-automation's `preview` RPC
 * for the thread that owns it, the way its `::browser-preview` directive reads
 * them: one read at a time, each held on the server until a newer frame, at
 * least 400 ms apart, backing off after a failure and stopping after five.
 * Reads only while `enabled` (visible, connected, expanded); `retry` starts
 * again after it stopped. A session found ended is noted for the whole
 * window, which ends its preview and its buttons together.
 */
function usePreviewFrames(session: BrowserSessionRef, enabled: boolean) {
  const sdk = useSdk();
  const [frame, setFrame] = useState<Frame | null>(null);
  const [status, setStatus] = useState<PreviewStatus>("connecting");
  // Frames newer than this one; the component is keyed by session, so it starts at 0.
  const sequence = useRef(0);
  const stopped = status === "unavailable";
  useEffect(() => {
    if (session.backend !== "local" || !enabled || stopped) return;
    const stop = new AbortController();
    let timer: number | null = null;
    let failures = 0;
    const read = async () => {
      const started = Date.now();
      let wait: number;
      try {
        const result = await sdk.plugins.callRpc({
          pluginId: BROWSER_PLUGIN_ID,
          method: "preview",
          input: {
            threadId: session.threadId,
            sessionId: session.sessionId,
            afterSequence: sequence.current,
            size: "thumbnail",
          },
          outputSchema: frameSchema,
          signal: stop.signal,
        });
        if (stop.signal.aborted) return;
        // A session past its lease answers at once with no frame; it has ended.
        if (result.session.state !== "ready" || result.session.expiresAt <= Date.now()) {
          noteSession(session.sessionId, { ended: true });
          return;
        }
        failures = 0;
        if (result.frame !== null) {
          sequence.current = result.frame.sequence;
          setFrame(result.frame);
        }
        setStatus("live");
        wait = Math.max(0, PREVIEW_MIN_INTERVAL_MS - (Date.now() - started));
      } catch {
        if (stop.signal.aborted) return;
        failures += 1;
        if (failures >= PREVIEW_MAX_FAILURES) {
          setStatus("unavailable");
          return;
        }
        // Frames stopped arriving: the view is no longer live.
        setStatus("reconnecting");
        wait = Math.min(1_000 * 2 ** failures, PREVIEW_MAX_BACKOFF_MS);
      }
      timer = window.setTimeout(() => void read(), wait);
    };
    void read();
    return () => {
      stop.abort();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [sdk, session.backend, session.threadId, session.sessionId, enabled, stopped]);
  // Leaving the stopped state starts reading again.
  const retry = useCallback(() => setStatus("connecting"), []);
  return { frame, status, retry };
}

const STATUS_TEXT: Record<PreviewStatus, string> = {
  live: "Live",
  connecting: "Connecting…",
  reconnecting: "Reconnecting…",
  unavailable: "Preview unavailable",
};

/**
 * A headless session's live view, collapsible, and collapsed on a compact
 * layout (following resizes until the user toggles it) so the banner keeps
 * its header in view. The view only shows the page: the user acts in the
 * session from its thread. An ended session shows none: the banner says it
 * ended once, under it.
 */
export function BrowserPreview({
  session,
  ended,
  compact,
}: {
  session: BrowserSessionRef;
  /** The banner's own read says the session ended. */
  ended: boolean;
  compact: boolean;
}) {
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = chosen ?? !compact;
  const visible = usePageVisible();
  const connected = useRealtimeConnectionState() === "connected";
  const { frame, status, retry } = usePreviewFrames(
    session,
    open && visible && connected && !ended,
  );
  if (session.backend !== "local" || ended) return null;
  const label = frame?.title.trim() || "Headless browser";
  const live = status === "live";
  return (
    <figure
      data-captain-browser-preview=""
      aria-label={`Browser preview: ${label}`}
      className="m-0 flex min-w-0 flex-col gap-1"
    >
      {open && (frame !== null || status === "connecting") ? (
        <div className="relative w-full max-w-md overflow-hidden rounded-md border border-border bg-muted aspect-video">
          {frame ? (
            <img
              alt={live ? `Live view of ${label}` : `Last view of ${label}`}
              src={`data:${frame.mimeType};base64,${frame.data}`}
              width={frame.width}
              height={frame.height}
              className={live ? "size-full object-contain" : "size-full object-contain opacity-60"}
            />
          ) : (
            <Skeleton aria-hidden className="size-full rounded-none motion-reduce:animate-none" />
          )}
        </div>
      ) : null}
      <figcaption className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setChosen(!open)}
          className={cn(
            TAP,
            surface.bannerHover,
            TEXT_ACTION_PRESS,
            "flex min-h-6 min-w-0 items-center gap-1 rounded-sm px-1 text-left hover:text-foreground",
          )}
        >
          <span className="min-w-0 truncate" title={frame?.url}>
            {open ? label : `Show live view · ${label}`}
          </span>
        </button>
        {open ? (
          <span aria-live="polite" className="shrink-0">
            · {STATUS_TEXT[status]}
          </span>
        ) : null}
        {open && status === "unavailable" ? (
          <button
            type="button"
            onClick={retry}
            className={cn(
              TAP,
              surface.bannerHover,
              TEXT_ACTION_PRESS,
              "shrink-0 rounded-sm px-1 underline underline-offset-2 hover:text-foreground",
            )}
          >
            Retry
          </button>
        ) : null}
      </figcaption>
    </figure>
  );
}

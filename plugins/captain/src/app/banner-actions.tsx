/**
 * The direct actions a banner item carries for a manual step: open its link,
 * open the browser-automation session the user acts in, or go to a pending
 * form (a secret request, a sudo approval). Each is the item's primary button;
 * none of them answers an ask.
 */
import { Skeleton } from "@bb-plugins/ui/skeleton";
import {
  experimental_useRpcMutation as useRpcMutation,
  useBbNavigate,
  useRealtimeConnectionState,
  useSdk,
  useSidebarSplitLayout,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { z } from "zod";
import {
  BROWSER_PLUGIN_ID,
  browserSessionListSchema,
  checkLinkUrl,
  sessionIsOpen,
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
  /** The registrable domain of `host`, which the button never clips. */
  site?: string;
  /** `ExternalLink`, `Globe`, `Lock`… */
  icon: string;
  tooltip: string;
};

/**
 * Open a link in the default browser, in a new tab with no opener; with
 * `bbBrowser`, bb opens it per this client's browser preference instead (its
 * in-app Browser where the client has one). Checked again here, so nothing but
 * an allowed `https:` or loopback `http:` URL ever opens.
 */
export function openLink(link: ItemLink, navigate: Pick<Navigate, "openUrl">): void {
  const check = checkLinkUrl(link.url);
  if (!check.ok) return;
  if (link.bbBrowser && navigate.openUrl(check.url)) return;
  window.open(check.url, "_blank", "noopener,noreferrer");
}

/** bb's pending-form surfaces in a thread's composer, by the interaction they show. */
const FORM_SELECTORS = {
  secret: '[data-testid="plugin-request-banner"][data-request-kind$="/secret-request"]',
  sudo: '[data-testid="plugin-request-banner"][data-request-kind$="/sudo-request"]',
  approval: '[data-testid="approval-banner"]',
  question: '[data-testid="user-question-banner"]',
  plan: '[data-testid="plan-review-banner"]',
  plugin: '[data-testid="plugin-request-banner"], [data-testid="plugin-interaction-shell"]',
} as const;
const ANY_FORM = Object.values(FORM_SELECTORS).join(", ");

/** The selector for the form a blocked row's interaction shows. */
export function formSelector(item: Pick<BlockedItem, "secret" | "sudo" | "interactionKind">) {
  if (item.secret) return FORM_SELECTORS.secret;
  if (item.sudo) return FORM_SELECTORS.sudo;
  const kind = item.interactionKind.toLowerCase();
  if (kind.includes("approval")) return FORM_SELECTORS.approval;
  if (kind.includes("question")) return FORM_SELECTORS.question;
  if (kind.includes("plan")) return FORM_SELECTORS.plan;
  if (kind === "plugin" || kind === "form") return FORM_SELECTORS.plugin;
  return ANY_FORM;
}

/**
 * Scroll to and focus a pending form inside one composer. A DOM hack: no SDK
 * API focuses a pending interaction. It matches the form by bb's
 * `data-testid` (and `data-request-kind`), opens it through its own
 * `aria-expanded` header toggle when collapsed (bb keeps a collapsed form's
 * inputs in the DOM, hidden), and focuses its first field, or its header when
 * it has none. It clicks and focuses only, on the user's click; it never reads
 * a value. False when the composer holds no such form.
 */
export function focusPendingForm(composer: Element, selector: string): boolean {
  const form = composer.querySelector<HTMLElement>(selector);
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

/** Stop waiting for a form, so a stale jump cannot take focus later. */
export function stopFormPoll(): void {
  window.clearTimeout(formPoll);
  formPoll = undefined;
}

/**
 * Open a thread beside the Captain (bb focuses the pane when the thread is
 * already open there) and focus its pending form once the pane renders it.
 * Gives up quietly after a few seconds: the thread is open either way.
 */
export function openThreadForm(
  threadId: string,
  selector: string,
  navigate: Pick<Navigate, "toThread">,
  layout: () => SplitLayout,
): void {
  stopFormPoll();
  navigate.toThread(threadId, { split: true });
  let waited = 0;
  const look = () => {
    formPoll = undefined;
    const composer = threadComposer(threadId, layout());
    if (composer !== null && focusPendingForm(composer, selector)) return;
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

/** A session as the banner last read it: open, ended, or not yet known (or unreadable). */
export type SessionState = "checking" | "open" | "ended" | "unknown";

const SESSION_READ_MS = 5_000;
const SESSION_RECHECK_MS = 60_000;

async function readSessionState(
  sdk: Sdk,
  ref: Pick<BrowserSessionRef, "sessionId" | "threadId">,
): Promise<SessionState> {
  try {
    const sessions = await sdk.plugins.callRpc({
      pluginId: BROWSER_PLUGIN_ID,
      method: "list",
      input: { threadId: ref.threadId },
      outputSchema: browserSessionListSchema,
      signal: AbortSignal.timeout(SESSION_READ_MS),
    });
    const found = sessions.find((each) => each.id === ref.sessionId);
    return found !== undefined && sessionIsOpen(found, Date.now()) ? "open" : "ended";
  } catch {
    // A failed read is no proof the session ended: keep its button.
    return "unknown";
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
 */
export function useSessionState(ref: BrowserSessionRef | null): {
  state: SessionState;
  recheck: () => Promise<SessionState>;
} {
  const sdk = useSdk();
  const visible = usePageVisible();
  const connected = useRealtimeConnectionState() === "connected";
  const [read, setRead] = useState<{ id: string; state: SessionState } | null>(null);
  const sessionId = ref?.sessionId ?? null;
  const threadId = ref?.threadId ?? null;
  const recheck = useCallback(async (): Promise<SessionState> => {
    if (sessionId === null || threadId === null) return "unknown";
    const state = await readSessionState(sdk, { sessionId, threadId });
    setRead({ id: sessionId, state });
    return state;
  }, [sdk, sessionId, threadId]);
  useEffect(() => {
    if (sessionId === null || threadId === null || !visible || !connected) return;
    let live = true;
    const poll = async () => {
      const state = await readSessionState(sdk, { sessionId, threadId });
      if (live) setRead({ id: sessionId, state });
    };
    void poll();
    const timer = window.setInterval(() => void poll(), SESSION_RECHECK_MS);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [sdk, sessionId, threadId, visible, connected]);
  const state = sessionId !== null && read?.id === sessionId ? read.state : "checking";
  return { state, recheck };
}

/**
 * Show a browser session where the user can act in it: its thread opens in a
 * split beside the Captain. A desktop session's bb Browser tab is selected too,
 * but only a tab tied to this session: the thread holds this one open desktop
 * session, and exactly one tab is under browser-automation's control. Resolves
 * false when the tab could not be tied, so the caller can say so.
 */
export async function openBrowserSession(
  ref: BrowserSessionRef,
  navigate: Pick<Navigate, "toThread">,
  sdk: Sdk,
): Promise<boolean> {
  navigate.toThread(ref.threadId, { split: true });
  if (ref.backend !== "desktop") return true;
  try {
    return await revealDesktopTab(ref, sdk);
  } catch {
    return false;
  }
}

/** The label browser-automation leases its desktop tabs under. */
const AUTOMATION_CONTROLLER = "Browser Automation";

async function revealDesktopTab(ref: BrowserSessionRef, sdk: Sdk): Promise<boolean> {
  const sessions = await sdk.plugins.callRpc({
    pluginId: BROWSER_PLUGIN_ID,
    method: "list",
    input: { threadId: ref.threadId },
    outputSchema: browserSessionListSchema,
    signal: AbortSignal.timeout(SESSION_READ_MS),
  });
  const now = Date.now();
  const open = sessions.filter((each) => each.backend === "desktop" && sessionIsOpen(each, now));
  if (open.length !== 1 || open[0]?.id !== ref.sessionId) return false;
  const browsers = sdk.experimental_desktopBrowsers;
  const { instances } = await browsers.listInstances({ hostId: ref.hostId });
  const controlled: { scope: Parameters<typeof browsers.listTabs>[0]; tabId: string }[] = [];
  for (const instance of instances) {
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
  session?: { state: SessionState; recheck: () => Promise<SessionState> };
  /** Ask the session's crew to reopen it; absent when no one can. */
  reopen?: () => void;
  /** Say something about the action's outcome under the item. */
  tell?: (message: string) => void;
};

const noLayout = () => null;

/**
 * The jump to a pending secret or sudo form: focus it under this banner when
 * it is the Captain's own, else open its thread beside this one and focus it
 * there.
 */
function formAction(item: BlockedItem, ctx: DirectContext): DirectAction | null {
  const kind = item.secret ? "secret" : item.sudo ? "sudo" : null;
  if (kind === null) return null;
  const own = ctx.captainId !== undefined && item.threadId === ctx.captainId;
  const selector = formSelector(item);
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
      if (composer !== null && focusPendingForm(composer, selector)) return;
      openThreadForm(item.threadId, selector, ctx.navigate, ctx.layout ?? noLayout);
    },
  };
}

function linkAction(link: ItemLink, ctx: DirectContext): DirectAction | null {
  const check = checkLinkUrl(link.url);
  if (!check.ok) return null;
  const where = link.bbBrowser ? " in bb's browser" : "";
  return {
    label: link.label,
    primary: true,
    direct: true,
    host: check.host,
    site: check.site,
    icon: link.bbBrowser ? "Globe" : "ExternalLink",
    tooltip: `Opens ${check.host}${where} (O)`,
    run: () => openLink(link, ctx.navigate),
  };
}

const UNTIED_TAB =
  "Opened the crew thread beside this one. Its Browser tab could not be tied to this session; pick it in the thread's Browser panel.";

function browserAction(
  browser: BrowserSessionRef,
  primary: boolean,
  ctx: DirectContext,
): DirectAction | null {
  const state = ctx.session?.state ?? "unknown";
  if (state === "ended") {
    if (ctx.reopen === undefined) return null;
    return {
      label: "Ask crew to reopen",
      primary,
      direct: true,
      icon: "RotateCcw",
      tooltip: "The browser session ended: ask its crew thread to open a new one (O)",
      run: ctx.reopen,
    };
  }
  return {
    label: "Open browser",
    primary,
    direct: true,
    icon: "AppWindow",
    tooltip:
      browser.backend === "desktop"
        ? "Open the crew thread beside this one, on its Browser tab (O)"
        : "Open the thread running this browser beside this one (O)",
    run: () => {
      void (async () => {
        // A session can end while the item waits; read it again first.
        const now = (await ctx.session?.recheck()) ?? "unknown";
        if (now === "ended") return;
        const tied = await openBrowserSession(browser, ctx.navigate, ctx.sdk);
        if (!tied) ctx.tell?.(UNTIED_TAB);
      })();
    },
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

/** The ask-crew-to-reopen call for an item's ended session, once per session. */
export function useReopen(
  captainId: string,
  browser: BrowserSessionRef | null,
  tell: (message: string) => void,
  fail: (message: string) => void,
): (() => void) | undefined {
  const mutation = useRpcMutation({ contract: captainContract, method: "reopenBrowser" });
  const sent = useRef(new Set<string>());
  if (browser === null || browser.threadId === captainId) return undefined;
  return () => {
    if (sent.current.has(browser.sessionId)) return;
    sent.current.add(browser.sessionId);
    mutation.mutate({ captainId, threadId: browser.threadId, sessionId: browser.sessionId }).then(
      () => tell("Asked the crew thread to open a new browser session."),
      (error: unknown) => {
        sent.current.delete(browser.sessionId);
        fail((error as Error).message);
      },
    );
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
type PreviewStatus = "connecting" | "live" | "ended" | "unavailable";

/** As browser-automation's own preview: at most 2.5 reads a second, backoff, and a cap. */
const PREVIEW_MIN_INTERVAL_MS = 400;
const PREVIEW_MAX_BACKOFF_MS = 15_000;
const PREVIEW_MAX_FAILURES = 5;

/**
 * A headless session's frames, read from browser-automation's `preview` RPC
 * for the thread that owns it, the way its `::browser-preview` directive reads
 * them: one read at a time, each held on the server until a newer frame, at
 * least 400 ms apart, backing off after a failure and stopping after five.
 * Reads only while `enabled` (visible, connected, expanded); `retry` starts
 * again after it stopped.
 */
function usePreviewFrames(session: BrowserSessionRef, enabled: boolean) {
  const sdk = useSdk();
  const [frame, setFrame] = useState<Frame | null>(null);
  const [status, setStatus] = useState<PreviewStatus>("connecting");
  // Frames newer than this one; the component is keyed by session, so it starts at 0.
  const sequence = useRef(0);
  const stopped = status === "ended" || status === "unavailable";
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
          setStatus("ended");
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
  ended: "Session ended",
  unavailable: "Preview unavailable",
};

/**
 * A headless session's live view, collapsible, and collapsed by default on a
 * compact layout so the banner keeps its header in view. The view only shows
 * the page: the user acts in the session from its thread.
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
  const [open, setOpen] = useState(!compact);
  const visible = usePageVisible();
  const connected = useRealtimeConnectionState() === "connected";
  const {
    frame,
    status: read,
    retry,
  } = usePreviewFrames(session, open && visible && connected && !ended);
  if (session.backend !== "local") return null;
  const status: PreviewStatus = ended ? "ended" : read;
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
            <Skeleton aria-hidden className="size-full rounded-none" />
          )}
        </div>
      ) : null}
      <figcaption className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="flex min-h-6 min-w-0 items-center gap-1 rounded-sm text-left pointer-coarse:min-h-11 hover:text-foreground"
        >
          <span className="min-w-0 truncate" title={frame?.url}>
            {open ? label : `Show live view · ${label}`}
          </span>
        </button>
        <span aria-live="polite" className="shrink-0">
          · {STATUS_TEXT[status]}
        </span>
        {status === "unavailable" ? (
          <button
            type="button"
            onClick={retry}
            className="shrink-0 rounded-sm underline underline-offset-2 pointer-coarse:min-h-11 hover:text-foreground"
          >
            Retry
          </button>
        ) : null}
      </figcaption>
    </figure>
  );
}

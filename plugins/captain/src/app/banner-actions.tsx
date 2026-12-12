import { Skeleton } from "@bb-plugins/ui/skeleton";
import { surface } from "@bb-plugins/ui/surface";
import { cn } from "@bb-plugins/ui/utils";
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
  type BrowserSession,
  type BrowserSessionRef,
  type ItemLink,
} from "../contract/link.ts";
import type { BlockedItem, QueueItem, SecretRequestRef } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import { TAP, TEXT_ACTION_PRESS } from "./banner-tokens.ts";
import { createKeyedStore } from "./collapsed-storage.ts";

type Navigate = ReturnType<typeof useBbNavigate>;
type Sdk = ReturnType<typeof useSdk>;
type SplitLayout = ReturnType<typeof useSidebarSplitLayout>;

export type DirectAction = {
  label: string;
  run: () => void;
  primary: boolean;
  direct: true;
  host?: string;
  icon: string;
  tooltip: string;
  disabled?: boolean;
};

export function openLink(link: ItemLink, navigate: Pick<Navigate, "openUrl">): boolean {
  const check = checkLinkUrl(link.url);
  if (!check.ok) return false;
  if (link.bbBrowser && navigate.openUrl(check.url)) return true;
  window.open(check.url, "_blank", "noopener,noreferrer");
  return true;
}

const requestKinds = (kinds: readonly string[]) =>
  kinds
    .map((kind) => `[data-testid="plugin-request-banner"][data-request-kind="${kind}"]`)
    .join(", ");

const FORM_SELECTORS = {
  secret: requestKinds(["scott-secrets/secret-request", "secrets/secret-request"]),
  sudo: requestKinds(["scott-secrets/sudo-request", "secrets/sudo-request"]),
  approval: '[data-testid="approval-banner"]',
  question: '[data-testid="user-question-banner"]',
  plan: '[data-testid="plan-review-banner"]',
  plugin: '[data-testid="plugin-request-banner"]',
} as const;

const FORM_ROOTS = [
  FORM_SELECTORS.approval,
  FORM_SELECTORS.question,
  FORM_SELECTORS.plan,
  FORM_SELECTORS.plugin,
].join(", ");

export function formSelector(
  item: Pick<BlockedItem, "secret" | "sudo" | "plan" | "interactionKind">,
) {
  if (item.secret) return FORM_SELECTORS.secret;
  if (item.sudo) return FORM_SELECTORS.sudo;
  if (item.plan) return FORM_SELECTORS.plan;
  const kind = item.interactionKind.toLowerCase();
  if (kind.includes("approval")) return FORM_SELECTORS.approval;
  if (kind.includes("question")) return FORM_SELECTORS.question;
  if (kind.includes("plan")) return FORM_SELECTORS.plan;
  return kind === "plugin" || kind === "form" ? FORM_SELECTORS.plugin : FORM_ROOTS;
}

export type FormTarget = { selector: string; index?: number | undefined };

function findPendingForm(composer: Element, target: FormTarget): HTMLElement | null {
  const forms = [...composer.querySelectorAll<HTMLElement>(FORM_ROOTS)].filter(
    (each) => each.parentElement?.closest(FORM_ROOTS) == null,
  );
  const placed = target.index === undefined ? undefined : forms[target.index];
  if (placed?.matches(target.selector)) return placed;
  const matching = forms.filter((each) => each.matches(target.selector));
  return matching.length === 1 ? (matching[0] ?? null) : null;
}

/** Scroll to and focus a pending form inside one composer (DOM hack: no SDK API). */
export function focusPendingForm(composer: Element, target: FormTarget): boolean {
  const form = findPendingForm(composer, target);
  if (form === null) return false;
  const toggle = form.querySelector<HTMLElement>("button[aria-expanded]");
  if (toggle?.getAttribute("aria-expanded") === "false") toggle.click();
  requestAnimationFrame(() => {
    const field = [
      ...form.querySelectorAll<HTMLElement>("input:not([type=hidden]), textarea"),
    ].find((each) => typeof each.checkVisibility !== "function" || each.checkVisibility());
    const dest = field ?? toggle ?? form;
    dest.scrollIntoView({ block: "nearest" });
    dest.focus({ preventScroll: true });
  });
  return true;
}

const FORM_WAIT_MS = 3_000;
const FORM_POLL_MS = 100;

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

let formPoll: number | undefined;
let mountedBanners = 0;

export function stopFormPoll(): void {
  window.clearTimeout(formPoll);
  formPoll = undefined;
}

export function useFormPollOwner(): void {
  useEffect(() => {
    mountedBanners += 1;
    return () => {
      mountedBanners -= 1;
    };
  }, []);
}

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

let latestLayout: SplitLayout = null;
const readLatestLayout = () => latestLayout;

export function useSplitLayoutReader(): () => SplitLayout {
  const layout = useSidebarSplitLayout();
  useEffect(() => {
    latestLayout = layout;
  }, [layout]);
  return readLatestLayout;
}

export type SessionNote = {
  ended?: boolean;
  reopen?: "pending" | "sent";
  opening?: boolean;
};
const NO_NOTE: SessionNote = {};
const sessionNoteStore = createKeyedStore<SessionNote>(NO_NOTE);

const noteSession = (sessionId: string, patch: SessionNote) =>
  sessionNoteStore.update(sessionId, (current) => ({ ...current, ...patch }));

export const clearSessionNotes = () => sessionNoteStore.clear();

export function useSessionNote(sessionId: string | null): SessionNote {
  return sessionNoteStore.useSelect((get) => (sessionId === null ? NO_NOTE : get(sessionId)));
}

export type SessionState = "checking" | "open" | "ended" | "unknown";
export type SessionRead = { state: SessionState; sessions: BrowserSession[] | null };

const SESSION_READ_MS = 5_000;
const SESSION_RECHECK_MS = 60_000;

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
    return { state: "unknown", sessions: null };
  } finally {
    bounded.done();
  }
}

function subscribeVisibility(onChange: () => void): () => void {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

export function usePageVisible(): boolean {
  return useSyncExternalStore(subscribeVisibility, () => document.visibilityState !== "hidden");
}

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

const AUTOMATION_CONTROLLER = "Browser Automation";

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

export function secretTitle(who: string, secret: SecretRequestRef): string {
  return `${who} needs secrets: ${secret.names.join(", ")}`;
}

export type DirectContext = {
  navigate: Navigate;
  sdk: Sdk;
  captainId?: string;
  root?: HTMLElement | null;
  layout?: () => SplitLayout;
  session?: {
    state: SessionState;
    note: SessionNote;
    recheck: (signal?: AbortSignal) => Promise<SessionRead>;
  };
  reopen?: () => void;
  tell?: (message: string) => void;
};

const noLayout = () => null;

export function formTarget(item: BlockedItem): FormTarget {
  return { selector: formSelector(item), index: item.formIndex };
}

function formAction(item: BlockedItem, ctx: DirectContext): DirectAction | null {
  const kind = item.secret ? "secret" : item.sudo ? "sudo" : null;
  if (kind === null) return null;
  const own = ctx.captainId !== undefined && item.threadId === ctx.captainId;
  const target = formTarget(item);
  return {
    label: kind === "secret" ? "Go to secret form" : "Go to sudo request",
    primary: true,
    direct: true,
    icon: kind === "secret" ? "Lock" : "ShieldCheck",
    tooltip: own
      ? "Focus the secure form under this banner (O)"
      : "Open the thread's secure form beside this one (O)",
    run: () => {
      const composer = own ? (ctx.root?.closest("[data-app-composer]") ?? null) : null;
      if (composer !== null && focusPendingForm(composer, target)) return;
      openThreadForm(item.threadId, target, ctx.navigate, ctx.layout ?? noLayout);
    },
  };
}

function linkAction(link: ItemLink, ctx: DirectContext): DirectAction | null {
  const check = checkLinkUrl(link.url);
  if (!check.ok) return null;
  return {
    label: link.label,
    primary: true,
    direct: true,
    host: check.host,
    icon: link.bbBrowser ? "Globe" : "ExternalLink",
    tooltip: `Opens ${check.host}${link.bbBrowser ? " through bb" : ""} (O)`,
    run: () => void openLink(link, ctx.navigate),
  };
}

const UNTIED_TAB =
  "Opened the crew thread beside this one. Its Browser tab could not be tied to this session; pick it in the thread's Browser panel.";
const ENDED_ON_OPEN = "Opened the thread beside this one, but its browser session has ended.";

async function openBrowser(browser: BrowserSessionRef, ctx: DirectContext): Promise<void> {
  if (sessionNoteStore.get(browser.sessionId).opening) return;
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

export function itemBrowser(item: QueueItem | undefined): BrowserSessionRef | null {
  if (
    item === undefined ||
    (item.kind !== "ask" && item.kind !== "note" && item.kind !== "blocked")
  )
    return null;
  return item.browser ?? null;
}

export function directActions(item: QueueItem, ctx: DirectContext): DirectAction[] {
  const actions: DirectAction[] = [];
  const push = (action: DirectAction | null) => {
    if (action !== null) actions.push(action);
  };
  if (item.kind === "blocked") push(formAction(item, ctx));
  if ((item.kind === "ask" || item.kind === "note") && item.link != null) {
    push(linkAction(item.link, ctx));
  }
  const browser = itemBrowser(item);
  if (browser !== null) push(browserAction(browser, actions.length === 0, ctx));
  return actions;
}

export function useReopen(
  captainId: string,
  browser: BrowserSessionRef | null,
  tell: (message: string) => void,
  fail: (message: string) => void,
): (() => void) | undefined {
  const mutation = useRpcMutation({ contract: captainContract, method: "reopenBrowser" });
  if (browser === null || browser.threadId === captainId) return undefined;
  return () => {
    if (sessionNoteStore.get(browser.sessionId).reopen !== undefined) return;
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

export const PREVIEW_MIN_INTERVAL_MS = 400;
export const PREVIEW_MAX_BACKOFF_MS = 15_000;
export const PREVIEW_MAX_FAILURES = 5;

function usePreviewFrames(session: BrowserSessionRef, enabled: boolean) {
  const sdk = useSdk();
  const [frame, setFrame] = useState<Frame | null>(null);
  const [status, setStatus] = useState<PreviewStatus>("connecting");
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
  const retry = useCallback(() => setStatus("connecting"), []);
  return { frame, status, retry };
}

const STATUS_TEXT: Record<PreviewStatus, string> = {
  live: "Live",
  connecting: "Connecting…",
  reconnecting: "Reconnecting…",
  unavailable: "Preview unavailable",
};

const CAPTION_BUTTON = cn(
  TAP,
  surface.bannerHover,
  TEXT_ACTION_PRESS,
  "rounded-sm px-1 hover:text-foreground",
);

export function BrowserPreview({
  session,
  ended,
  compact,
}: {
  session: BrowserSessionRef;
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
        <div className="relative aspect-video w-full max-w-md overflow-hidden rounded-md border border-border bg-muted">
          {frame ? (
            <img
              alt={live ? `Live view of ${label}` : `Last view of ${label}`}
              src={`data:${frame.mimeType};base64,${frame.data}`}
              width={frame.width}
              height={frame.height}
              className={cn("size-full object-contain", !live && "opacity-60")}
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
          className={cn(CAPTION_BUTTON, "flex min-h-6 min-w-0 items-center gap-1 text-left")}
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
            className={cn(CAPTION_BUTTON, "shrink-0 underline underline-offset-2")}
          >
            Retry
          </button>
        ) : null}
      </figcaption>
    </figure>
  );
}

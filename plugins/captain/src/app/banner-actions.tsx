/**
 * The direct actions a banner item carries for a manual step: open its link,
 * open the browser-automation session the user acts in, or go to a pending
 * secret form. Each is the item's primary button; none of them answers an ask.
 */
import { useBbNavigate, useSdk } from "@get-bb/plugin-sdk/app";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { checkLinkUrl, type BrowserSessionRef, type ItemLink } from "../contract/link.ts";
import type { QueueItem, SecretRequestRef } from "../contract/queue.ts";

type Navigate = ReturnType<typeof useBbNavigate>;
type Sdk = ReturnType<typeof useSdk>;

/** A direct action: it opens something, so it takes `O` rather than a number key. */
export type DirectAction = {
  label: string;
  run: () => void;
  primary: boolean;
  direct: true;
  /** The host the button opens, shown on it so the destination is never hidden. */
  host?: string;
  /** `ExternalLink`, `Globe`, `Lock`… */
  icon: string;
  tooltip: string;
};

export const BROWSER_PLUGIN_ID = "browser-automation";

/**
 * Open a link. Checked again here, so nothing but an allowed `https:` or
 * loopback `http:` URL ever opens. `bbBrowser` hands it to bb, which opens its
 * in-app Browser where the client has one and the user's link setting allows,
 * and the default browser otherwise; without it, the default browser opens it
 * in a new tab with no opener.
 */
export function openLink(link: ItemLink, navigate: Pick<Navigate, "openUrl">): void {
  const check = checkLinkUrl(link.url);
  if (!check.ok) return;
  if (link.bbBrowser && navigate.openUrl(check.url)) return;
  window.open(check.url, "_blank", "noopener,noreferrer");
}

/**
 * Focus the Captain thread's own pending secret form, which bb renders in
 * place of the composer under the banner. A DOM hack: no SDK API focuses a
 * pending interaction. On click only, it finds bb's
 * `data-testid="plugin-request-banner"` with a `…/secret-request`
 * `data-request-kind` in the banner's own composer, expands it through its
 * own `aria-expanded` toggle when collapsed, and focuses its first field.
 */
export function focusOwnSecretForm(root: HTMLElement | null): boolean {
  const scope = root?.closest("[data-app-composer]") ?? document;
  const form = scope.querySelector<HTMLElement>(
    '[data-testid="plugin-request-banner"][data-request-kind$="/secret-request"]',
  );
  if (form === null) return false;
  const field = () => form.querySelector<HTMLElement>("input:not([type=hidden]), textarea");
  if (field() === null) {
    form.querySelector<HTMLElement>('button[aria-expanded="false"]')?.click();
  }
  requestAnimationFrame(() => {
    const target = field() ?? form;
    target.scrollIntoView({ block: "nearest" });
    target.focus();
  });
  return true;
}

/**
 * Show a browser session where the user can act in it: its thread opens in a
 * split beside the Captain, and a desktop session's bb Browser tab is selected
 * in that thread's side panel. The tab read is best effort: bb's web client has
 * no desktop Browser, and the thread alone still shows the session.
 */
export function openBrowserSession(ref: BrowserSessionRef, navigate: Navigate, sdk: Sdk): void {
  navigate.toThread(ref.threadId, { split: true });
  if (ref.backend !== "desktop") return;
  void revealDesktopTab(ref, sdk).catch(() => undefined);
}

async function revealDesktopTab(ref: BrowserSessionRef, sdk: Sdk): Promise<void> {
  const browsers = sdk.experimental_desktopBrowsers;
  const { instances } = await browsers.listInstances({ hostId: ref.hostId });
  for (const instance of instances) {
    const scope = {
      hostId: ref.hostId,
      instanceId: instance.instanceId,
      generation: instance.generation,
      threadId: ref.threadId,
    };
    const { tabs } = await browsers.listTabs(scope);
    // The session's tab is the one browser-automation holds control of.
    const tab = tabs.find((each) => each.control !== null) ?? tabs[0];
    if (tab === undefined) continue;
    await browsers.revealTab({ ...scope, tabId: tab.tabId });
    return;
  }
}

/** The line a secret request's row shows: who asks, and for which variables. */
export function secretTitle(who: string, secret: SecretRequestRef): string {
  return `${who} needs secrets: ${secret.names.join(", ")}`;
}

/** The jump to a pending secret form: focus it under the banner, or open its thread beside. */
function secretAction(
  item: Extract<QueueItem, { kind: "blocked" }>,
  ctx: DirectContext,
): DirectAction {
  const own = ctx.captainId !== undefined && item.threadId === ctx.captainId;
  return {
    label: "Add secrets",
    primary: true,
    direct: true,
    icon: "Lock",
    tooltip: own
      ? "Go to the secure form under this banner (O)"
      : "Open the thread's secure form beside this one (O)",
    run: () => {
      if (own && focusOwnSecretForm(ctx.root ?? null)) return;
      ctx.navigate.toThread(item.threadId, { split: true });
    },
  };
}

function linkAction(link: ItemLink, host: string, navigate: Navigate): DirectAction {
  const where = link.bbBrowser ? " in bb's browser" : "";
  return {
    label: link.label,
    primary: true,
    direct: true,
    host,
    icon: link.bbBrowser ? "Globe" : "ExternalLink",
    tooltip: `${link.label} — opens ${host}${where} (O)`,
    run: () => openLink(link, navigate),
  };
}

function browserAction(browser: BrowserSessionRef, primary: boolean, ctx: DirectContext) {
  const action: DirectAction = {
    label: "Open browser",
    primary,
    direct: true,
    icon: "AppWindow",
    tooltip:
      browser.backend === "desktop"
        ? "Open the browser tab the crew left for you, beside this thread"
        : "Open the thread running this browser, beside this one",
    run: () => openBrowserSession(browser, ctx.navigate, ctx.sdk),
  };
  return action;
}

type DirectContext = {
  navigate: Navigate;
  sdk: Sdk;
  captainId?: string;
  root?: HTMLElement | null;
};

/**
 * The item's direct actions, primary first: its link, then its browser
 * session, or the jump to a pending secret form. Empty for any other item,
 * which keeps its buttons exactly as before.
 */
export function directActions(item: QueueItem, ctx: DirectContext): DirectAction[] {
  if (item.kind === "blocked") return item.secret == null ? [] : [secretAction(item, ctx)];
  if (item.kind !== "ask" && item.kind !== "note") return [];
  const actions: DirectAction[] = [];
  const link = item.link ?? null;
  const check = link === null ? null : checkLinkUrl(link.url);
  if (link !== null && check?.ok) actions.push(linkAction(link, check.host, ctx.navigate));
  const browser = item.browser ?? null;
  if (browser !== null) actions.push(browserAction(browser, actions.length === 0, ctx));
  return actions;
}

const frameSchema = z.object({
  session: z.looseObject({ state: z.string(), backend: z.string() }),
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
/** Wait after a failed read before the next one. */
const RETRY_MS = 3_000;

/**
 * A headless session's live view, read from browser-automation's own
 * `preview` RPC for the thread that owns the session: the frames its
 * `::browser-preview` directive shows in chat. The directive itself cannot
 * render here, because it reads the session through the message's thread.
 * Reads only while the page is visible, one at a time; each read waits on the
 * server for a newer frame.
 */
export function BrowserPreview({ session }: { session: BrowserSessionRef }) {
  const sdk = useSdk();
  const [frame, setFrame] = useState<Frame | null>(null);
  const [status, setStatus] = useState<PreviewStatus>("connecting");
  const sequence = useRef(0);
  useEffect(() => {
    if (session.backend !== "local") return;
    const stop = new AbortController();
    sequence.current = 0;
    const loop = async () => {
      while (!stop.signal.aborted) {
        if (document.visibilityState !== "visible") {
          await new Promise<void>((resolve) => {
            const wake = () => {
              document.removeEventListener("visibilitychange", wake);
              resolve();
            };
            document.addEventListener("visibilitychange", wake);
            stop.signal.addEventListener("abort", wake, { once: true });
          });
          continue;
        }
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
          if (result.session.state !== "ready") {
            setStatus("ended");
            return;
          }
          if (result.frame !== null) {
            sequence.current = result.frame.sequence;
            setFrame(result.frame);
          }
          setStatus("live");
        } catch {
          if (stop.signal.aborted) return;
          setStatus("unavailable");
          await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
        }
      }
    };
    void loop();
    return () => stop.abort();
  }, [sdk, session.backend, session.threadId, session.sessionId]);
  if (session.backend !== "local") return null;
  const label = frame?.title.trim() || "Headless browser";
  const statusText =
    status === "live"
      ? "Live"
      : status === "connecting"
        ? "Connecting…"
        : status === "ended"
          ? "Session ended"
          : "Preview unavailable";
  return (
    <figure
      data-captain-browser-preview=""
      aria-label={`Browser preview: ${label}`}
      className="m-0 flex min-w-0 flex-col gap-1"
    >
      <div className="relative w-full max-w-md overflow-hidden rounded-md border border-border bg-muted aspect-video">
        {frame ? (
          <img
            alt={`Live view of ${label}`}
            src={`data:${frame.mimeType};base64,${frame.data}`}
            width={frame.width}
            height={frame.height}
            className="size-full object-contain"
          />
        ) : (
          <div aria-hidden className="size-full animate-pulse bg-muted" />
        )}
      </div>
      <figcaption className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
        <span className="min-w-0 truncate" title={frame?.url}>
          {label}
        </span>
        <span aria-live="polite" className="shrink-0">
          · {statusText}
        </span>
      </figcaption>
    </figure>
  );
}

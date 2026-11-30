import { useEffect, useMemo, useRef } from "react";
import { toast } from "sonner";
import {
  canShare,
  fitSharePayload,
  hasCapability,
  resolveHttpShareUrl,
  share,
  type SharePayload,
} from "@bb-plugins/ui/lib/native-shell";

/**
 * Build a raw thread-link share payload from `PluginSidebarThread.href`.
 * Returns `null` when no valid http(s) URL can be resolved.
 */
export function threadSharePayload({
  href,
  title,
}: {
  href: string | null | undefined;
  title?: string | null;
}): SharePayload | null {
  const url = resolveHttpShareUrl(href);
  if (url === undefined) return null;
  const cleanedTitle = title?.trim();
  return {
    title: cleanedTitle && cleanedTitle.length > 0 ? cleanedTitle : "Thread",
    url,
  };
}

function pageHrefForThread(threadId: string): string | undefined {
  if (typeof window === "undefined") return undefined;
  const encoded = encodeURIComponent(threadId);
  const { pathname } = window.location;
  const suffix = `/threads/${encoded}`;
  if (pathname.endsWith(suffix) || pathname.endsWith(`${suffix}/`)) return pathname;
  return undefined;
}

/** Resolve a command-palette share payload from the active page thread route. */
export function resolveCommandThreadSharePayload(threadId: string): SharePayload | null {
  const pageHref = pageHrefForThread(threadId);
  if (pageHref === undefined) return null;
  const title = typeof document !== "undefined" ? document.title || undefined : undefined;
  const payload = threadSharePayload({ href: pageHref, title });
  return payload === null ? null : fitSharePayload(payload);
}

export function canShareCommandThread(threadId: string | null): boolean {
  return threadId !== null && canShare() && resolveCommandThreadSharePayload(threadId) !== null;
}

export function shareCommandThreadLink(threadId: string): Promise<boolean> {
  const payload = resolveCommandThreadSharePayload(threadId);
  return payload === null ? Promise.resolve(false) : share(payload).then(reportShareResult);
}

/**
 * Say when a share failed rather than doing nothing. `share` resolves true when
 * the user dismisses the sheet, so false is a real refusal; the mobile bridge is
 * the exception, since it also resolves false for a sheet held open past its
 * 10 s request timeout, so its result is not reported.
 */
function reportShareResult(ok: boolean): boolean {
  if (!ok && !hasCapability("share")) toast.error("Could not share the thread link.");
  return ok;
}

/** How long a share may stay unsettled before a tap is accepted again, as in `useShareAction`. */
const SHARE_PENDING_TIMEOUT_MS = 10_000;

/**
 * `useShareAction` from `@bb-plugins/ui/share-button`, plus a toast when the
 * share fails. Returns null when sharing is unavailable or `payload` is null.
 */
export function useThreadShare(payload: SharePayload | null): (() => void) | null {
  const available = useMemo(() => canShare(), []);
  // The pending share's token; a late settle from an earlier, timed-out share must not clear it.
  const pendingRef = useRef<object | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timerRef.current), []);
  const fitted = useMemo(
    () => (available && payload ? fitSharePayload(payload) : null),
    [available, payload],
  );
  return useMemo(
    () =>
      fitted === null
        ? null
        : () => {
            if (pendingRef.current !== null) return;
            const token = {};
            const release = () => {
              if (pendingRef.current !== token) return;
              pendingRef.current = null;
              clearTimeout(timerRef.current);
            };
            pendingRef.current = token;
            timerRef.current = setTimeout(release, SHARE_PENDING_TIMEOUT_MS);
            void share(fitted).then(reportShareResult).finally(release);
          },
    [fitted],
  );
}

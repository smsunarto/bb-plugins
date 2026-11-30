import {
  canShare,
  fitSharePayload,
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
  return payload === null ? Promise.resolve(false) : share(payload);
}

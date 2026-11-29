import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

import {
  canShare,
  fitSharePayload,
  resolveHttpShareUrl,
  share,
  type SharePayload,
} from "./native-shell.ts";

interface CachedThreadShareMeta {
  href: string;
  title: string | null;
}

const threadShareMeta = new Map<string, CachedThreadShareMeta>();

/** Cache `PluginSidebarThread.href` and title for the command palette when sharing is available. */
export function rememberThreadShareMeta(threads: readonly PluginSidebarThread[]): void {
  threadShareMeta.clear();
  for (const thread of threads) {
    if (thread.href) {
      threadShareMeta.set(thread.id, { href: thread.href, title: thread.displayTitle ?? null });
    }
  }
}

/** Build the canonical http(s) URL for a thread from `PluginSidebarThread.href`. */
export function buildThreadShareUrl(href: string | null | undefined): string | undefined {
  return resolveHttpShareUrl(href);
}

/**
 * Build and clip a thread-link share payload from `PluginSidebarThread.href`.
 * Returns `null` when no valid http(s) URL can be resolved so callers never
 * show a dead Share action.
 */
export function threadSharePayload({
  href,
  title,
}: {
  href: string | null | undefined;
  title?: string | null;
}): SharePayload | null {
  const url = buildThreadShareUrl(href);
  if (url === undefined) return null;
  const cleanedTitle = title?.trim();
  return fitSharePayload({
    title: cleanedTitle && cleanedTitle.length > 0 ? cleanedTitle : "Thread",
    url,
  });
}

function pageHrefForThread(threadId: string): string | undefined {
  if (typeof window === "undefined") return undefined;
  const encoded = encodeURIComponent(threadId);
  const { pathname } = window.location;
  const suffix = `/threads/${encoded}`;
  if (pathname.endsWith(suffix) || pathname.endsWith(`${suffix}/`)) return pathname;
  return undefined;
}

/** Resolve a command-palette share payload from cached `PluginSidebarThread.href` or the active thread route. */
export function resolveCommandThreadSharePayload(threadId: string): SharePayload | null {
  const cached = threadShareMeta.get(threadId);
  if (cached !== undefined) {
    return threadSharePayload({ href: cached.href, title: cached.title });
  }
  const pageHref = pageHrefForThread(threadId);
  if (pageHref === undefined) return null;
  const title = typeof document !== "undefined" ? document.title || undefined : undefined;
  return threadSharePayload({ href: pageHref, title });
}

export function canShareCommandThread(threadId: string | null): boolean {
  return threadId !== null && canShare() && resolveCommandThreadSharePayload(threadId) !== null;
}

export function shareCommandThreadLink(threadId: string): Promise<boolean> {
  const payload = resolveCommandThreadSharePayload(threadId);
  return payload === null ? Promise.resolve(false) : share(payload);
}

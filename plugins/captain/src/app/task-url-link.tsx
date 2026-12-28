import { isNativeShell } from "@bb-plugins/ui/lib/native-shell";
import { UrlLink, useBbNavigate, type UrlLinkProps } from "@get-bb/plugin-sdk/app";
import { useEffect, type MouseEvent } from "react";
import { linearUrl } from "../contract/task-url.ts";
import { createValueStore } from "./collapsed-storage.ts";

const PREFERENCE_KEY = "captain.linearApp.v1";
function readPreference() {
  try {
    return localStorage.getItem(PREFERENCE_KEY) !== "false";
  } catch {
    return true;
  }
}

const preference = createValueStore(readPreference());
let subscribers = 0;

function syncPreference(event?: StorageEvent) {
  if (!event || event.key === PREFERENCE_KEY || event.key === null) {
    preference.set(readPreference());
  }
}

function watchPreference() {
  if (++subscribers === 1) {
    window.addEventListener("storage", syncPreference);
    // Another tab may have changed the setting while no links were mounted.
    syncPreference();
  }
  return () => {
    if (--subscribers === 0) window.removeEventListener("storage", syncPreference);
  };
}

export function useLinearApp() {
  useEffect(watchPreference, []);
  return preference.use();
}

export function setLinearApp(enabled: boolean) {
  preference.set(enabled);
  try {
    localStorage.setItem(PREFERENCE_KEY, String(enabled));
  } catch {
    // The choice still applies for this session when storage is unavailable.
  }
}

export function linearDesktop() {
  return (
    typeof window !== "undefined" &&
    !isNativeShell() &&
    !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent) &&
    !window.matchMedia?.("(pointer: coarse)").matches
  );
}

export function webShortcut() {
  return /Mac/i.test(navigator.platform) ? "⌘-click" : "Ctrl-click";
}

// https://linear.app/docs/get-the-app keeps the hostname after the scheme.
export function linearDeepLink(href: string) {
  if (!linearUrl(href)) return null;
  const url = new URL(href);
  if (!/^\/(?:[^/]+\/)?issue\/[^/]+(?:\/|$)/u.test(url.pathname)) return null;
  return "linear://" + url.host + url.pathname + url.search + url.hash;
}

/** A click that asks for nothing special, so the link may choose where it opens. */
export const isPlainClick = (event: MouseEvent): boolean =>
  !event.defaultPrevented &&
  event.button === 0 &&
  !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);

export function TaskUrlLink({ href, title, onClick, ...props }: UrlLinkProps) {
  const navigate = useBbNavigate();
  const enabled = useLinearApp();
  const deepLink = enabled && linearDesktop() ? linearDeepLink(href) : null;
  if (!deepLink) return <UrlLink {...props} href={href} title={title} onClick={onClick} />;
  return (
    <UrlLink
      {...props}
      href={href}
      title={`${title || "Open in Linear"} app (${webShortcut()} for web)`}
      onClick={(event) => {
        onClick?.(event);
        if (!isPlainClick(event) || props.target || props.download) return;
        event.preventDefault();
        navigate.openUrl(deepLink);
      }}
    />
  );
}

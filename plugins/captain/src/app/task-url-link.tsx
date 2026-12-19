import { isNativeShell } from "@bb-plugins/ui/lib/native-shell";
import { UrlLink, useBbNavigate, type UrlLinkProps } from "@get-bb/plugin-sdk/app";
import { linearUrl } from "../contract/task-url.ts";
import { createValueStore } from "./collapsed-storage.ts";

const key = "captain.linearApp.v1";
function readPreference() {
  try {
    return localStorage.getItem(key) !== "false";
  } catch {
    return true;
  }
}

const preference = createValueStore(readPreference());
export const useLinearApp = preference.use;
export function setLinearApp(enabled: boolean) {
  preference.set(enabled);
  try {
    localStorage.setItem(key, String(enabled));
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

export function TaskUrlLink({ href, title, onClick, ...props }: UrlLinkProps) {
  const navigate = useBbNavigate();
  const enabled = useLinearApp();
  const deepLink = enabled && linearDesktop() ? linearDeepLink(href) : null;
  if (!deepLink) return <UrlLink {...props} href={href} title={title} onClick={onClick} />;
  return (
    <UrlLink
      {...props}
      href={href}
      title={`${title} app (${webShortcut()} for web)`}
      onClick={(event) => {
        onClick?.(event);
        if (
          event.defaultPrevented ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey ||
          props.target ||
          props.download
        )
          return;
        event.preventDefault();
        navigate.openUrl(deepLink);
      }}
    />
  );
}

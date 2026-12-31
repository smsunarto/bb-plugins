import { emitIncomingPromptLink } from "./events";
import { parsePromptLinkUrl, stripPromptLinkFromUrl } from "../../core/prompt-link-url";

/**
 * Lightweight content script that parses incoming prompt links on initial load,
 * hashchange, and popstate, immediately cleans the URL via history.replaceState
 * so reloads never re-trigger, and dispatches the sanitized payload to the overlay.
 */
export function mountPromptLinkListener(win: Window, signal: AbortSignal): () => void {
  const consumeCurrentUrl = () => {
    if (signal.aborted) return;
    const href = win.location.href;
    const parsed = parsePromptLinkUrl(href);
    if (!parsed) return;

    const cleaned = stripPromptLinkFromUrl(href);
    try {
      win.history.replaceState(win.history.state, "", cleaned);
    } catch {
      // Ignore History API restrictions in sandboxed test frames.
    }
    emitIncomingPromptLink(parsed);
  };

  consumeCurrentUrl();

  win.addEventListener("hashchange", consumeCurrentUrl, { signal });
  win.addEventListener("popstate", consumeCurrentUrl, { signal });

  return () => {
    win.removeEventListener("hashchange", consumeCurrentUrl);
    win.removeEventListener("popstate", consumeCurrentUrl);
  };
}

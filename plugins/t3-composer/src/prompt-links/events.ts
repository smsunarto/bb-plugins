import type { ComposerSelection } from "@get-bb/plugin-sdk/app";
import type { ParsedPromptLink } from "./url";

export const PROMPT_LINK_RECEIVED_EVENT = "t3-composer:prompt-link";
export const PROMPT_LINK_NOTICE_EVENT = "t3-composer:prompt-link-notice";

export interface PromptLinkSeed {
  text: string;
  providerId?: string;
  model?: string;
  onApplied?: (applied: ComposerSelection | null, error: string | null) => void;
  /** The popup could not be loaded, so the link is still unopened. */
  onFailed?: () => void;
}

export interface PromptLinkNotice {
  id: string;
  variant: "warning" | "default" | "success";
  title: string;
  messages: readonly string[];
  autoDismissMs?: number;
}

// Links and notices wait here until the overlay takes them, each link once.
let waitingLinks: readonly ParsedPromptLink[] = [];
let bufferedNotice: PromptLinkNotice | null = null;

export function emitIncomingPromptLink(link: ParsedPromptLink): void {
  waitingLinks = [...waitingLinks, link];
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PROMPT_LINK_RECEIVED_EVENT));
}

export function takePromptLinks(): readonly ParsedPromptLink[] {
  const links = waitingLinks;
  waitingLinks = [];
  return links;
}

export function emitPromptLinkNotice(notice: PromptLinkNotice): void {
  bufferedNotice = notice;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PROMPT_LINK_NOTICE_EVENT));
}

export function takePromptLinkNotice(): PromptLinkNotice | null {
  const notice = bufferedNotice;
  bufferedNotice = null;
  return notice;
}

export function resetPromptLinkBuffersForTest(): void {
  waitingLinks = [];
  bufferedNotice = null;
}

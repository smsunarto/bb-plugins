import type { ComposerSelection } from "@get-bb/plugin-sdk/app";
import type { ParsedPromptLink } from "./url";

export const PROMPT_LINK_RECEIVED_EVENT = "t3-composer:prompt-link";
export const PROMPT_LINK_NOTICE_EVENT = "t3-composer:prompt-link-notice";

export interface PromptLinkSeed {
  text: string;
  providerId?: string;
  model?: string;
  onApplied?: (applied: ComposerSelection | null, error: string | null) => void;
}

export interface PromptLinkNotice {
  id: string;
  variant: "warning" | "default" | "success";
  title: string;
  messages: readonly string[];
  autoDismissMs?: number;
}

let bufferedLink: ParsedPromptLink | null = null;
let bufferedNotice: PromptLinkNotice | null = null;

export function emitIncomingPromptLink(link: ParsedPromptLink): void {
  bufferedLink = link;
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<ParsedPromptLink>(PROMPT_LINK_RECEIVED_EVENT, { detail: link }),
    );
  }
}

export function takeBufferedPromptLink(): ParsedPromptLink | null {
  const link = bufferedLink;
  bufferedLink = null;
  return link;
}

export function emitPromptLinkNotice(notice: PromptLinkNotice): void {
  bufferedNotice = notice;
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<PromptLinkNotice>(PROMPT_LINK_NOTICE_EVENT, { detail: notice }),
    );
  }
}

export function takeBufferedPromptLinkNotice(): PromptLinkNotice | null {
  const notice = bufferedNotice;
  bufferedNotice = null;
  return notice;
}

export function resetPromptLinkBuffersForTest(): void {
  bufferedLink = null;
  bufferedNotice = null;
}

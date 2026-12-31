import type { ComposerDraftSnapshot, ComposerSelection } from "@get-bb/plugin-sdk/app";
import type { ParsedPromptLink } from "../../core/prompt-link-url";

/** Says that a link or a notice is waiting. */
export const PROMPT_LINK_EVENT = "t3-composer:prompt-link";

/** A link the new-thread popup opens on. The opening ends with `onShown` or `onFailed`, once. */
export interface PromptLinkSeed {
  text: string;
  /** The draft the person let the link replace. The popup gives the link back over any other. */
  replaces?: ComposerDraftSnapshot;
  projectId: string | null;
  providerId?: string;
  model?: string;
  /** Aborted when nobody waits for the opening any more. A popup opened only for it closes. */
  signal: AbortSignal;
  /** The prompt is in the popup's composer. */
  onShown: () => void;
  onFailed: () => void;
  onApplied?: (applied: ComposerSelection | null, error: string | null) => void;
}

export interface PromptLinkNotice {
  id: string;
  variant: "warning" | "default" | "success";
  title: string;
  messages: readonly string[];
  autoDismissMs?: number;
}

// Links and notices wait here until the prompt-link UI takes them, each once.
let waitingLinks: readonly ParsedPromptLink[] = [];
let waitingNotice: PromptLinkNotice | null = null;

export function emitIncomingPromptLink(link: ParsedPromptLink): void {
  waitingLinks = [...waitingLinks, link];
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PROMPT_LINK_EVENT));
}

export function emitPromptLinkNotice(notice: PromptLinkNotice): void {
  waitingNotice = notice;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PROMPT_LINK_EVENT));
}

export function hasPromptLinkNews(): boolean {
  return waitingLinks.length > 0 || waitingNotice !== null;
}

export function takePromptLinks(): readonly ParsedPromptLink[] {
  const links = waitingLinks;
  waitingLinks = [];
  return links;
}

export function takePromptLinkNotice(): PromptLinkNotice | null {
  const notice = waitingNotice;
  waitingNotice = null;
  return notice;
}

export function resetPromptLinkBuffersForTest(): void {
  waitingLinks = [];
  waitingNotice = null;
}

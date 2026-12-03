import type { ComponentType } from "react";
import * as sdkApp from "@get-bb/plugin-sdk/app";

/*
 * bb 0.51 (Plugin SDK 0.6.216) added the thread rail and the hooks behind its
 * outline. The repo pins SDK 0.6.157 types (BBP-261 bumps them), so these are
 * narrow local copies of the 0.6.216 shapes this feature reads. At runtime the
 * build takes `@get-bb/plugin-sdk/app` from bb, so the hooks exist on bb 0.51+;
 * on older bb they are undefined and the rail slot is never registered.
 */

/** `ExperimentalConversationOutlineItem`, the fields the navigator reads. */
export interface OutlineItem {
  id: string;
  messageSeq: number;
  /** The thread that sent this user message, or null for the person's own prompt. */
  senderThreadId: string | null;
}

/** `ExperimentalConversationOutline`. */
export interface ConversationOutline {
  status: "loading" | "ready" | "error";
  items: readonly OutlineItem[];
}

/** `ExperimentalTimelineViewport`. */
export interface TimelineViewport {
  /** Conversation message ids with any part in view, top to bottom. */
  visibleMessageIds: readonly string[];
  atLatest: boolean;
}

/** `ExperimentalThreadRailProps`. */
export interface ThreadRailProps {
  threadId: string;
  projectId: string;
  environment: { id: string } | null;
  visible: boolean;
}

/** `ExperimentalThreadRailRegistration`. */
export interface ThreadRailRegistration {
  id: string;
  order?: number;
  component: ComponentType<ThreadRailProps>;
}

interface RailSdk {
  experimental_useConversationOutline?: (
    threadId: string,
    role: "user" | "assistant",
    options?: { enabled?: boolean },
  ) => ConversationOutline;
  experimental_useTimelineViewport?: () => TimelineViewport | null;
}

const railSdk = sdkApp as unknown as RailSdk;

const NO_OUTLINE: ConversationOutline = { status: "loading", items: [] };

/** `experimental_useConversationOutline`; empty where bb has no rail. */
export const useConversationOutline: NonNullable<RailSdk["experimental_useConversationOutline"]> =
  railSdk.experimental_useConversationOutline ?? (() => NO_OUTLINE);

/** `experimental_useTimelineViewport`; null where bb has no rail. */
export const useTimelineViewport: NonNullable<RailSdk["experimental_useTimelineViewport"]> =
  railSdk.experimental_useTimelineViewport ?? (() => null);

/** `navigate.toThread` with SDK 0.6.216's `messageSeq` option. */
export type RevealMessage = (threadId: string, options: { messageSeq: number }) => void;

/** `app.slots.experimental_threadRail`, when this bb has it. */
export function threadRailSlot(
  slots: object,
): ((registration: ThreadRailRegistration) => void) | null {
  const register = (slots as { experimental_threadRail?: unknown }).experimental_threadRail;
  return typeof register === "function"
    ? (register.bind(slots) as (registration: ThreadRailRegistration) => void)
    : null;
}

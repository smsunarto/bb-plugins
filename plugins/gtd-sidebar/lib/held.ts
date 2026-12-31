import type { PluginSidebarThread } from "@get-bb/plugin-sdk";

/** Why bb's concurrency limit holds the thread's next turn, once `holdThread` has said so. */
export const heldReason = (thread: PluginSidebarThread): string | undefined =>
  (thread as { heldReason?: string }).heldReason;

/** The reason wherever a row says it: its slot's description and its tooltip. */
export const heldLine = (reason: string): string => `Waiting for a free slot: ${reason}`;

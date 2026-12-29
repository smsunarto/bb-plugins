import { toast } from "sonner";
import type { SideChatSummary } from "../../shared/side-chats-core.ts";

/** Long enough to notice the mistake and reach Undo, as for a deleted project script. */
export const UNDO_MS = 10_000;

/**
 * Side chats the user deleted that the server still has: waiting for Undo, or being deleted.
 * It outlives the tab, because its toast does: a chat deleted just before switching threads can
 * still be taken back. A reload forgets it, and the chat, which nothing touched yet, is back.
 */
const held = new Map<string, ReturnType<typeof setTimeout>>();

export type HeldDeleteChange = "held" | "undone" | "deleted" | "failed";
type Listener = (parentThreadId: string, chatId: string, change: HeldDeleteChange) => void;
const listeners = new Set<Listener>();

export function subscribeHeldDeletes(listener: Listener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function announce(chat: SideChatSummary, change: HeldDeleteChange): void {
  for (const listener of listeners) listener(chat.parentThreadId, chat.id, change);
}

/** The list as the user left it, whichever read or cache it came from. */
export function withoutHeld(sideChats: readonly SideChatSummary[]): SideChatSummary[] {
  return sideChats.filter((chat) => !held.has(chat.id));
}

/** Hides `chat` at once and offers Undo. `remove` deletes it for good once that time is over. */
export function holdDelete(chat: SideChatSummary, remove: () => Promise<void>): void {
  if (held.has(chat.id)) return;
  let undoable = true;

  const commit = async () => {
    undoable = false;
    toast.dismiss(toastId);
    try {
      await remove();
      held.delete(chat.id);
      announce(chat, "deleted");
    } catch (reason) {
      held.delete(chat.id);
      announce(chat, "failed");
      toast.error(`Could not delete ${chat.title}`, {
        description: reason instanceof Error ? reason.message : undefined,
      });
    }
  };
  const timer = setTimeout(() => void commit(), UNDO_MS);
  held.set(chat.id, timer);

  const toastId = toast.success(`Deleted ${chat.title}`, {
    // The timer closes it, so Undo never shows after the chat is gone for good.
    duration: Infinity,
    action: {
      label: "Undo",
      onClick: () => {
        // A click while the toast fades out comes too late.
        if (!undoable) return;
        clearTimeout(timer);
        held.delete(chat.id);
        announce(chat, "undone");
      },
    },
  });
  announce(chat, "held");
}

/** Drops every held delete without sending it (used by tests). */
export function clearHeldDeletes(): void {
  for (const timer of held.values()) clearTimeout(timer);
  held.clear();
}

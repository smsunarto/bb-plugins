// Pure rules behind useSuperseded: whether a reply has been answered, and
// which thread changes can change that. No React, no DOM, no SDK.

/** One message of BB's conversation outline (`sdk.threads.conversationOutline`), in thread order. */
export interface OutlineItem {
  readonly id: string;
  readonly role: "assistant" | "user";
}

/** A user row's event sequence, from its `<thread>:user-seed:<seq>` id; null for any other id. */
function userSeq(id: string): number | null {
  const match = /:user-seed:(\d+)$/.exec(id);
  return match === null ? null : Number(match[1]);
}

/** Build once per outline read. All fences ask for both values on every React snapshot. */
export class ReplyIndex {
  private readonly positions = new Map<string, number>();
  private readonly lastUser: number = -1;

  constructor(items: readonly OutlineItem[]) {
    let highest = -1;
    for (const [index, item] of items.entries()) {
      // Preserve the first match if an id occurs more than once.
      if (!this.positions.has(item.id)) this.positions.set(item.id, index);
      if (item.role !== "user") continue;
      // BB can list a rejected steer at the end. Ignore rows older than a user row already seen.
      const seq = userSeq(item.id);
      if (seq !== null && seq < highest) continue;
      this.lastUser = index;
      if (seq !== null) highest = seq;
    }
  }

  position(messageId: string): number | null {
    return this.positions.get(messageId) ?? null;
  }

  /** Null for a nested agent's message or a reply the outline no longer lists. */
  hasLaterUserMessage(messageId: string): boolean | null {
    const index = this.position(messageId);
    return index === null ? null : this.lastUser > index;
  }
}

/** The part of BB's `thread:changed` realtime event this module reads. */
export interface ThreadChange {
  readonly changes: readonly string[];
  readonly metadata?: { readonly eventTypes?: readonly string[] };
}

/**
 * Thread events that add, accept, reject or drop a user message. Every user
 * message (typed, sent by a plugin or the CLI, dispatched from the queue)
 * enters as `client/turn/requested`; the rest cover steering, manager
 * messages and context resets.
 */
const CONVERSATION_EVENTS: Readonly<Record<string, true>> = {
  "client/thread/start": true,
  "client/turn/requested": true,
  "client/turn/rejected": true,
  "client/turn/start": true,
  "turn/input/accepted": true,
  "turn/started": true,
  "system/manager/user_message": true,
  "thread/context/cleared": true,
  "thread/compacted": true,
};

/**
 * Whether a change can move a user message in or out of the outline, so it
 * must be read again. Streaming deltas and tool progress never can, which
 * keeps a running reply from refetching on every token.
 */
export function affectsConversation(change: ThreadChange): boolean {
  return change.changes.some((kind) => {
    if (kind === "history-rewritten" || kind === "history-compacted") return true;
    if (kind !== "events-appended") return false;
    const types = change.metadata?.eventTypes;
    // An append that doesn't say what it appended may be anything.
    return types === undefined || types.some((type) => Object.hasOwn(CONVERSATION_EVENTS, type));
  });
}

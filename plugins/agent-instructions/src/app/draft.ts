import {
  blockOf,
  isReadOnlyRefusal,
  NOT_SAVED_READ_ONLY,
  sameBlock,
  type Block,
} from "../shared/block.ts";
import type { Rule, RulesState } from "../shared/rules.ts";

export type SaveRules = (input: {
  rules: Rule[];
  revision: number;
}) => Promise<RulesState & { saved: boolean }>;

export type DraftSnapshot = {
  /** The stored state the draft is based on. `draft === base.rules` means nothing is unsaved. */
  base: RulesState;
  draft: Rule[];
  /** What is stored, after a save was refused because it was based on an old revision. */
  conflict: RulesState | null;
  error: string | null;
  /** The last save was refused because the store is read-only; the draft shows what is stored. */
  refused: boolean;
  /** `scheduled` while an edit waits for its pause, `sending` while its save is in flight. */
  save: "idle" | "scheduled" | "sending";
  /**
   * The block from the newest state received, whatever its revision: a block starts and
   * clears without a new revision.
   */
  block: Block;
};

/** A draft that shows `stored` with nothing unsaved. */
function fresh(stored: RulesState, block: Block): DraftSnapshot {
  return {
    base: stored,
    draft: stored.rules,
    conflict: null,
    error: null,
    refused: false,
    save: "idle",
    block,
  };
}

/** What a store holds before anything was saved to it: nothing, at revision 0. */
const emptyDraft = () => fresh({ revision: 0, rules: [] }, {});

/**
 * The editable copy of the rules. Edits autosave after a pause, one save at a
 * time, each naming the revision it was based on so it cannot delete rules
 * added elsewhere. It outlives the instructions page, so leaving the page never
 * drops a pending edit or a refused save.
 */
export function createRulesDraft({
  delayMs,
  onStored,
  onFailed,
  now = Date.now,
}: {
  delayMs: number;
  onStored: (state: RulesState) => void;
  /** A save threw; `refused` when the store refused it as read-only. */
  onFailed?: (refused: boolean) => void;
  /** The clock `receive`'s `receivedAt` is read from. */
  now?: () => number;
}) {
  let snapshot = emptyDraft();
  // When the shown refusal began; only a state received since then may clear it.
  let refusedAt = 0;
  // The newest stored state seen from any source. Revisions only move forward.
  let newest: RulesState | null = null;
  let saveRules: SaveRules | null = null;
  let epoch = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();

  function update(change: Partial<DraftSnapshot>) {
    snapshot = { ...snapshot, ...change };
    notify();
  }
  function notify() {
    for (const listener of listeners) listener();
  }
  function seen(stored: RulesState) {
    if (newest === null || stored.revision > newest.revision) newest = stored;
  }
  /** Takes the block from the newest state received; true when it changed. */
  function takeBlock(stored: Block): boolean {
    const block = blockOf(stored);
    if (sameBlock(block, snapshot.block)) return false;
    snapshot = { ...snapshot, block };
    return true;
  }
  /** Drops what is unsaved, as the store refuses edits, and says so. */
  function refuse() {
    clearTimeout(timer);
    refusedAt = now();
    const shown =
      newest !== null && newest.revision > snapshot.base.revision ? newest : snapshot.base;
    snapshot = {
      ...fresh(shown, { ...snapshot.block, readOnly: true }),
      error: NOT_SAVED_READ_ONLY,
      refused: true,
    };
  }
  /** Shows the newest stored rules when nothing here is unsaved. */
  function catchUp() {
    const { base, draft, conflict, save } = snapshot;
    if (draft !== base.rules || conflict !== null || save !== "idle") return;
    if (newest === null || newest.revision <= base.revision) return;
    // A refusal stays shown until the next edit; nothing else carries over.
    const { refused } = snapshot;
    snapshot = {
      ...fresh(newest, snapshot.block),
      ...(refused ? { error: NOT_SAVED_READ_ONLY, refused } : {}),
    };
    notify();
  }
  function schedule() {
    clearTimeout(timer);
    const { base, draft, conflict, error, save } = snapshot;
    if (save === "sending") return;
    if (draft === base.rules || conflict !== null || error !== null) {
      if (save !== "idle") update({ save: "idle" });
      return;
    }
    timer = setTimeout(() => void send(), delayMs);
    update({ save: "scheduled" });
  }
  async function send() {
    const startedAt = epoch;
    const { base, draft } = snapshot;
    if (saveRules === null) return;
    update({ save: "sending" });
    try {
      const result = await saveRules({ rules: draft, revision: base.revision });
      if (startedAt !== epoch) return;
      const stored = {
        ...blockOf(result),
        revision: result.revision,
        rules: result.saved ? draft : result.rules,
      };
      seen(stored);
      takeBlock(result);
      if (result.saved) {
        update({ base: stored });
        onStored(stored);
      } else {
        update({ conflict: stored });
      }
    } catch (error) {
      if (startedAt !== epoch) return;
      const message = error instanceof Error ? error.message : String(error);
      if (isReadOnlyRefusal(error) || snapshot.block.readOnly === true) {
        // The store refuses edits: show what is stored, not an edit that never landed.
        refuse();
      } else if (snapshot.draft === draft) {
        // A newer edit may already fix what failed, so it saves instead.
        update({ error: message });
      }
      onFailed?.(snapshot.refused);
    } finally {
      if (startedAt === epoch) update({ save: "idle" });
    }
    if (startedAt !== epoch) return;
    catchUp();
    schedule();
  }

  return {
    /** Reset between isolated previews/tests, after all consumers have unmounted. */
    resetForTest() {
      epoch++;
      clearTimeout(timer);
      timer = undefined;
      refusedAt = 0;
      snapshot = emptyDraft();
      newest = null;
      saveRules = null;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot: () => snapshot,
    /**
     * The draft as the page should show it. The first stored rules a page
     * supplies become the base, so the page never renders before the draft
     * has them. Later fetches go through `receive`.
     */
    snapshotFor(server: RulesState): DraftSnapshot {
      if (newest === null) {
        newest = server;
        snapshot = fresh(server, blockOf(server));
      }
      return snapshot;
    },
    /** The latest way to reach the server. Call on every render. */
    connect(next: SaveRules) {
      saveRules = next;
    },
    /**
     * Takes in stored rules from a fetch that arrived at `receivedAt`. Only a newer revision
     * replaces the rules, so a late or cached fetch never rolls back a save made since. A block
     * always counts, but lifting one that refused an edit takes a state received since the
     * refusal: a failed refetch hands back the cached state from before it.
     */
    receive(stored: RulesState, receivedAt?: number) {
      seen(stored);
      const stale =
        snapshot.refused &&
        stored.readOnly !== true &&
        (receivedAt === undefined || receivedAt < refusedAt);
      const changed = !stale && takeBlock(stored);
      const { base, draft, conflict, save } = snapshot;
      const unsaved = draft !== base.rules || conflict !== null;
      if (snapshot.block.readOnly === true && unsaved && save !== "sending") {
        // An edit made before the store turned read-only can no longer save.
        refuse();
        notify();
        return;
      }
      if (snapshot.refused && snapshot.block.readOnly !== true) {
        // The block cleared, so the refusal no longer explains anything.
        snapshot = { ...snapshot, error: null, refused: false };
        notify();
      } else if (changed) {
        notify();
      }
      catchUp();
    },
    edit(rules: Rule[]) {
      update({ draft: rules, error: null, refused: false });
      schedule();
    },
    /** Drop local edits and show the rules as stored. */
    takeTheirs() {
      const { conflict } = snapshot;
      if (conflict === null) return;
      update({ base: conflict, draft: conflict.rules, conflict: null });
      catchUp();
    },
    /** Keep local edits and save them over the stored rules. */
    keepMine() {
      const { base, conflict } = snapshot;
      if (conflict === null) return;
      update({ base: { ...base, revision: conflict.revision }, conflict: null });
      schedule();
    },
  };
}

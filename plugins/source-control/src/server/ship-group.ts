/**
 * Ship all on a grouped card: one message to the thread naming every Change
 * on it, for its agent to ship. Ported from code-review
 * (`src/server/rpc/ship-group-prompt.ts`, `instructions/ship-group.md`).
 * Merge all is not this: the card merges each pull request itself.
 *
 * Ship it on a thread's own card is the same message for one thread's work,
 * committed or not, read from its row rather than named by the card. It also
 * asks the agent to settle the thread once the work has merged; Ship all does not.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { findBranch, type Placement, type ThreadChange } from "../core/change.ts";
import {
  checkoutDirective,
  parseCheckoutWorkKey,
  type CheckoutTarget,
  type CheckoutWork,
} from "../core/checkout-work.ts";
import { summarize } from "../core/status.ts";
import { instructionFiles } from "@bb-plugins/instructions";
import type { GroupEntry } from "../core/directive.ts";
import type { TrackOwnName } from "./publish.ts";
import { localMatch } from "./review-change.ts";
import type { Store } from "./store.ts";
import { parseChangeKey, type ChangeDetail } from "../core/review.ts";
import type { ChangeKey } from "../core/ids.ts";
import { message } from "./host-calls.ts";

const files = instructionFiles(import.meta.url);

/** One Change as the agent needs it to ship: where it is and the head the card showed. */
function describe(entry: GroupEntry, detail: ChangeDetail | undefined) {
  const parsed = parseChangeKey(entry.key);
  if (detail?.state !== "change")
    return { change: entry.key, head: entry.revision, note: "Source Control could not read it." };
  const { row } = detail;
  const head = detail.head ?? entry.revision;
  if (row.number !== null && parsed?.kind === "gh")
    return {
      pullRequest: `${row.repo}#${row.number}`,
      url: row.url,
      branch: row.branch,
      base: row.baseRef,
      head,
    };
  return {
    branch: row.branch,
    repository: row.repo,
    ...(parsed?.kind === "local" ? { hostId: parsed.hostId, gitDir: parsed.commonDir } : {}),
    head,
  };
}

export function shipGroupPrompt(
  entries: readonly GroupEntry[],
  details: Readonly<Record<string, ChangeDetail>>,
): string {
  const changes = entries.map((entry) => describe(entry, details[entry.key]));
  return files.read("ship-group", { changes: JSON.stringify({ changes }, null, 2) });
}

/** Where a Change's branch is checked out: the checkout bb lists with it, and its local name. */
export type ShipMatch = { placement: Placement; branch: string };

export function shipMatch(store: Store, key: ChangeKey): ShipMatch | null {
  const found = localMatch(store, key);
  const branch = found ? findBranch(found.workspace, found.row.branch) : null;
  return found && branch ? { placement: found.placement, branch: branch.name } : null;
}

/**
 * Why a Change cannot be shipped safely, or null: each branch a checkout
 * has is first pointed at its own name, and a branch no listed checkout has
 * cannot be, so it is refused. A pull request with no checkout ships as is.
 */
async function prepare(
  entry: GroupEntry,
  detail: ChangeDetail | undefined,
  deps: { match: (key: ChangeKey) => ShipMatch | null; track: TrackOwnName },
): Promise<string | null> {
  const found = deps.match(entry.key);
  if (found) {
    const refused = await deps.track(found.placement, found.branch);
    return refused === null ? null : `${found.branch}: ${refused}`;
  }
  if (detail?.state === "change" && detail.row.number !== null) return null;
  const name = detail?.state === "change" ? detail.row.branch : entry.key;
  return `${name}: no checkout bb lists has this branch, so bb can't make sure a push publishes it under its own name. Ship it from the thread that works on it.`;
}

export function createShipGroup(deps: {
  bb: BbPluginApi;
  detail: (keys: readonly ChangeKey[]) => Readonly<Record<string, ChangeDetail>>;
  /** The checkout bb lists with the Change's branch; null when none has it. */
  match: (key: ChangeKey) => ShipMatch | null;
  track: TrackOwnName;
}) {
  return async function shipGroup(
    threadId: string,
    entries: readonly GroupEntry[],
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    const details = deps.detail(entries.map((entry) => entry.key));
    // Every branch is prepared at once; one refusal sends nothing.
    const refusals = await Promise.all(
      entries.map((entry) => prepare(entry, details[entry.key], deps)),
    );
    const refused = refusals.find((each) => each !== null);
    if (refused) return { ok: false, message: refused };
    try {
      const text = shipGroupPrompt(entries, details);
      await deps.bb.sdk.threads.send({
        threadId,
        mode: "queue-if-active",
        input: [{ type: "text", text, mentions: [] }],
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, message: message(error) };
    }
  };
}

/** The work as the thread's agent needs it to ship: where, which branch, and what is uncommitted. */
export function shipThreadPrompt(
  row: Extract<ThreadChange, { state: "checkout" }>,
  /** The card's target, when it names a checkout or branch other than the thread's own. */
  at: CheckoutTarget | null = null,
): string {
  const summary = summarize(row);
  const pr = summary?.pullRequest ?? null;
  const state = {
    checkout: row.placement.path,
    branch: summary?.branch?.name ?? null,
    head: summary?.branch?.head ?? null,
    ...(pr ? { pullRequest: pr.url } : {}),
    uncommittedFiles: summary?.uncommitted ?? null,
  };
  return files.read("ship-thread", {
    state: JSON.stringify(state, null, 2),
    card: at ? checkoutDirective(at) : "::source-control",
  });
}

export function createShipThread(deps: {
  bb: BbPluginApi;
  read: (threadIds: readonly string[]) => Readonly<Record<string, ThreadChange>>;
  readAt: (keys: readonly string[]) => Readonly<Record<string, CheckoutWork>>;
  track: TrackOwnName;
}) {
  return async function shipThread(
    threadId: string,
    at?: string,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    const target = at === undefined ? null : parseCheckoutWorkKey(at);
    // A card ships only through the thread it is in.
    if (at !== undefined && target?.threadId !== threadId)
      return { ok: false, message: "This card names no checkout of this thread's." };
    const row = at === undefined ? deps.read([threadId])[threadId] : deps.readAt([at])[at]?.row;
    if (row?.state !== "checkout")
      return {
        ok: false,
        message: row?.state === "none" ? row.reason : "This thread has no checkout to ship from.",
      };
    // The agent may push: the branch publishes under its own name, never as the default branch.
    const branch = summarize(row)?.branch;
    if (branch) {
      const refused = await deps.track(row.placement, branch.name);
      if (refused !== null) return { ok: false, message: refused };
    }
    try {
      await deps.bb.sdk.threads.send({
        threadId,
        mode: "queue-if-active",
        input: [{ type: "text", text: shipThreadPrompt(row, target), mentions: [] }],
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, message: message(error) };
    }
  };
}

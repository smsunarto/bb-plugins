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
import { rowsOf } from "./review-sources.ts";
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

/** Where a Change's branch is checked out: a checkout bb lists, and the branch's local name there. */
type ShipMatch = { placement: Placement; branch: string };

/**
 * The listed checkouts the receiving thread's agent could push the Change's
 * branch from, on its host (`hostId`, null when the thread has no checkout):
 * those whose read holds the Change, else, for a GitHub Change, those of its
 * repository with a branch of its name, which a pull request's key misses
 * when the checkout keys the branch under another owner. With none on that
 * host, the first checkout anywhere whose read holds it, as before.
 * Checkouts on other hosts are not waited on: a sleeping one would hold
 * Ship all to the action deadline.
 */
function shipMatches(store: Store, key: ChangeKey, hostId: string | null): ShipMatch[] {
  const keyed: ShipMatch[] = [];
  for (const placement of store.checkoutsWith(key)) {
    const workspace = store.local(placement.hostId, placement.path).read?.value;
    if (!workspace) continue;
    const row = rowsOf(store, placement, { workspace }).find((each) => each.key === key);
    const branch = row ? findBranch(workspace, row.branch) : null;
    if (branch) keyed.push({ placement, branch: branch.name });
  }
  const here = keyed.filter((match) => match.placement.hostId === hostId);
  if (here.length > 0) return here;
  if (keyed.length > 0) return keyed.slice(0, 1);
  const parsed = parseChangeKey(key);
  if (parsed?.kind !== "gh" || hostId === null) return [];
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  return store.checkouts().flatMap((placement): ShipMatch[] => {
    if (placement.hostId !== hostId) return [];
    const workspace = store.local(placement.hostId, placement.path).read?.value;
    const home = workspace?.github?.repo;
    if (!workspace || !home || !same(home.owner, parsed.repo.owner)) return [];
    const branch = same(home.name, parsed.repo.name) ? findBranch(workspace, parsed.branch) : null;
    return branch ? [{ placement, branch: branch.name }] : [];
  });
}

/**
 * Why a Change cannot be shipped safely, or null: the branch is first
 * pointed at its own name in each checkout the agent could push it from.
 * A branch no listed checkout has is refused; a pull request with none
 * ships as is, since a branch checked out for it later tracks its own name.
 */
async function prepare(
  entry: GroupEntry,
  detail: ChangeDetail | undefined,
  hostId: string | null,
  deps: { store: Store; track: TrackOwnName },
): Promise<string | null> {
  const found = shipMatches(deps.store, entry.key, hostId);
  if (found.length > 0) {
    const refusals = await Promise.all(
      found.map(async ({ placement, branch }) => {
        const refused = await deps.track(placement, branch);
        return refused === null ? null : `${branch}: ${refused}`;
      }),
    );
    return refusals.find((each) => each !== null) ?? null;
  }
  if (detail?.state === "change" && detail.row.number !== null) return null;
  const name = detail?.state === "change" ? detail.row.branch : entry.key;
  return `${name}: no checkout bb lists has this branch, so bb can't make sure a push publishes it under its own name. Ship it from the thread that works on it.`;
}

export function createShipGroup(deps: {
  bb: BbPluginApi;
  detail: (keys: readonly ChangeKey[]) => Readonly<Record<string, ChangeDetail>>;
  store: Store;
  track: TrackOwnName;
}) {
  return async function shipGroup(
    threadId: string,
    entries: readonly GroupEntry[],
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    const details = deps.detail(entries.map((entry) => entry.key));
    // Every branch is prepared at once; one refusal sends nothing.
    const at = deps.store.placement(threadId);
    const hostId = at?.state === "checkout" ? at.placement.hostId : null;
    const refusals = await Promise.all(
      entries.map((entry) => prepare(entry, details[entry.key], hostId, deps)),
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
    // The agent may push: first make sure the branch publishes under its own name.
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
